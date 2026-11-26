export default {
  worker: {
    name: 'ecnu-times-api',
    entrypoint: './index.js',
    compatibilityDate: '2025-04-01',
    domains: ['times-api.myecnu.org'],
    env: {
      SITE_URL: { type: 'text', value: 'https://times.myecnu.org' },
      RESEND_FROM: { type: 'text', value: '华师旧闻缓递 <times@myecnu.org>' },
      SUBSCRIBERS: { type: 'kv', id: '94beb621b5404c428af7e38fc39917ce' },
      AUTH_GUARD: { type: 'durable-object', worker: 'ecnu-times-api', exportName: 'AuthGuard' },
      SECRET_KEY: { type: 'secret' },
      RESEND_API_KEY: { type: 'secret' },
    },
    exports: {
      AuthGuard: { type: 'durable-object', storage: 'sqlite' },
    },
  },
}
