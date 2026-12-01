/** @type {import('next').NextConfig} */
const nextConfig = {
  eslint: {
    ignoreDuringBuilds: true,
  },
  typescript: {
    ignoreBuildErrors: true,
  },
  images: {
    unoptimized: true,
  },
  async redirects() {
    return [
      // ── Murder at Mistletoe Manor now lives on Doorly ──────────────────
      // Buyers were sent this link on Etsy and it has to keep working, so
      // the address stays and forwards rather than being retired. Both apps
      // read the same database and the same `murder-mistletoe-manor` rows,
      // so an order number and the doors already opened carry straight over.
      //
      // Note the slugs differ by one word: the public path here has always
      // been `murder-at-mistletoe-manor`, while the calendar's id — and its
      // path on Doorly — is `murder-mistletoe-manor`.
      //
      // Deliberately temporary. A permanent redirect is cached by browsers
      // more or less for ever, and this is being turned on mid-season: if it
      // has to come back off, a 307 stops the moment the rule does.
      //
      // Only this calendar moves. Christmas Conspiracy, A Very Sudoku
      // Christmas and A Very Crossword Christmas are still served here and
      // must not be forwarded — they have no doors on Doorly.
      {
        source: '/murder-at-mistletoe-manor',
        destination: 'https://doorlyhq.com/murder-mistletoe-manor',
        permanent: false,
      },
      {
        source: '/murder-at-mistletoe-manor/:day*',
        destination: 'https://doorlyhq.com/murder-mistletoe-manor/:day*',
        permanent: false,
      },
    ]
  },
}

export default nextConfig
