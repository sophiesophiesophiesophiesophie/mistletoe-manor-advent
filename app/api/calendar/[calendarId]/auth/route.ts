import { NextResponse } from "next/server"
import { cookies } from "next/headers"
import { randomUUID } from "crypto"
import { createAdminClient } from "@/lib/supabase/server"
import { orderExists, createPasswordlessAccount } from "@/lib/calendars/password-auth"

const RATE_LIMIT_WINDOW_MINUTES = 10
const RATE_LIMIT_MAX_ATTEMPTS = 5

// Past this many devices on one order code, the code is probably being shared
// beyond one buyer (their own phone + laptop, plus a little headroom). It is a
// reporting threshold, not a gate: going over it is logged, never refused.
const MAX_DEVICES_PER_ORDER = 3
const DEVICE_COOKIE_NAME = "doorly_device_id"

function getClientIp(request: Request): string {
  // Vercel/most proxies set x-forwarded-for as "client, proxy1, proxy2..."
  const forwarded = request.headers.get("x-forwarded-for")
  if (forwarded) return forwarded.split(",")[0].trim()
  return request.headers.get("x-real-ip") || "unknown"
}

export async function POST(request: Request, { params }: { params: Promise<{ calendarId: string }> }) {
  try {
    const { calendarId } = await params
    const body = await request.json()
    const { orderId } = body

    console.log("[v0] Auth request:", { calendarId, orderId: orderId ? "provided" : "missing" })

    if (!orderId) {
      return NextResponse.json({ error: "Order ID is required" }, { status: 400 })
    }

    const supabase = createAdminClient()
    const ip = getClientIp(request)
    const cookieStore = await cookies()

    // ── Rate limit: max N attempts per IP per calendar per window ─────────────
    // Stops both scripted free-riding (guessing unclaimed codes at volume) and
    // griefing real buyers (pre-claiming plausible order numbers before they arrive).
    const windowStart = new Date(Date.now() - RATE_LIMIT_WINDOW_MINUTES * 60 * 1000).toISOString()
    const { count: recentAttempts, error: rateLimitError } = await supabase
      .from("calendar_auth_attempts")
      .select("id", { count: "exact", head: true })
      .eq("calendar_id", calendarId)
      .eq("ip_address", ip)
      .gte("created_at", windowStart)

    if (rateLimitError) {
      // Fail open on infra errors — don't lock out real buyers because the
      // rate-limit table had a hiccup. Just log it and continue.
      console.error("[v0] Rate limit check failed:", rateLimitError)
    } else if ((recentAttempts || 0) >= RATE_LIMIT_MAX_ATTEMPTS) {
      return NextResponse.json(
        { error: "Too many attempts. Please wait a few minutes and try again." },
        { status: 429 }
      )
    }

    // Log this attempt (best-effort — don't block the request on it)
    supabase.from("calendar_auth_attempts").insert({ calendar_id: calendarId, ip_address: ip }).then(
      ({ error }) => { if (error) console.error("[v0] Failed to log auth attempt:", error) }
    )

    // Opportunistic cleanup of old rows (~5% of requests) so the table doesn't grow unbounded
    if (Math.random() < 0.05) {
      const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
      supabase.from("calendar_auth_attempts").delete().lt("created_at", dayAgo).then(() => {})
    }

    // ── Validate the order number ─────────────────────────────────────────────
    // Etsy order numbers are digits, which is all this calendar has ever
    // accepted; trimming and upper-casing matches Doorly, so a code pasted
    // with a stray space behaves the same on both.
    const normalizedOrderId = String(orderId).trim().toUpperCase()

    if (!/^[A-Z0-9]+$/.test(normalizedOrderId)) {
      return NextResponse.json(
        { error: "Order confirmation number must contain only letters and numbers" },
        { status: 400 }
      )
    }

    if (normalizedOrderId.length < 8 || normalizedOrderId.length > 12) {
      return NextResponse.json(
        { error: "Order confirmation number must be between 8 and 12 characters" },
        { status: 400 }
      )
    }

    // Check if order exists in database for this specific calendar
    const exists = await orderExists(calendarId, normalizedOrderId)

    if (!exists) {
      const result = await createPasswordlessAccount(calendarId, normalizedOrderId)
      if (!result.success) {
        return NextResponse.json(
          { error: result.error || "Failed to create account" },
          { status: result.error?.includes("different calendar") ? 403 : 500 }
        )
      }
    }

    // ── Device count: see when a code is being passed around ─────────────────
    // Identify this browser via a long-lived cookie (not IP — too noisy for
    // legitimate buyers on mobile/shared wifi). This records how many devices
    // a code reaches; it no longer refuses any of them. See below for why.
    let deviceId = cookieStore.get(DEVICE_COOKIE_NAME)?.value
    if (!deviceId) {
      deviceId = randomUUID()
      cookieStore.set(DEVICE_COOKIE_NAME, deviceId, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 60 * 60 * 24 * 365,
      })
    }

    const { data: existingDevice } = await supabase
      .from("calendar_order_devices")
      .select("id")
      .eq("calendar_id", calendarId)
      .eq("order_id", normalizedOrderId)
      .eq("device_id", deviceId)
      .maybeSingle()

    if (!existingDevice) {
      const { count: deviceCount, error: deviceCountError } = await supabase
        .from("calendar_order_devices")
        .select("id", { count: "exact", head: true })
        .eq("calendar_id", calendarId)
        .eq("order_id", normalizedOrderId)

      if (deviceCountError) {
        // Fail open — same reasoning as the rate limit above.
        console.error("[v0] Device count check failed:", deviceCountError)
      } else if ((deviceCount || 0) >= MAX_DEVICES_PER_ORDER) {
        // Counted and logged, but never refused.
        //
        // The cap assumed a device cookie that survives between visits, and on
        // some phones it does not — a buyer's single phone then looks like a
        // new device every visit and spends a slot each time, so the cap locked
        // out the paying customer it was meant to protect. Sharing a code costs
        // a few pounds; shutting a buyer out of a calendar they paid for costs
        // far more, and the cap cannot tell the two apart while the cookie is
        // unreliable. The count stays as something to look at; the door stays
        // open.
        console.warn(
          `[v0] Order ${normalizedOrderId} on ${calendarId} is now on device ${(deviceCount || 0) + 1}, over the soft limit of ${MAX_DEVICES_PER_ORDER}`
        )
      }

      const { error: deviceInsertError } = await supabase
        .from("calendar_order_devices")
        .insert({ calendar_id: calendarId, order_id: normalizedOrderId, device_id: deviceId })
      if (deviceInsertError) console.error("[v0] Failed to record device:", deviceInsertError)
    }

    // Order exists or was just created, and this device is within the cap —
    // authenticate the user.
    cookieStore.set(
      `calendar_auth_${calendarId}`,
      JSON.stringify({
        orderId: normalizedOrderId,
        authenticated: true,
        timestamp: Date.now(),
      }),
      {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 60 * 60 * 24 * 30, // 30 days
      },
    )

    return NextResponse.json({ success: true }, { status: 200 })
  } catch (error) {
    console.error("[v0] Auth error:", error)
    const errorMessage = error instanceof Error ? error.message : "Unknown error"
    return NextResponse.json(
      {
        error: "Authentication failed",
        details: process.env.NODE_ENV === "development" ? errorMessage : undefined,
      },
      { status: 500 }
    )
  }
}
