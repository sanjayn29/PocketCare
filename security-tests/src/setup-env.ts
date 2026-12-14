// Must be imported first: app modules read this at load time.
// Points the app at the local test Worker (helpers.startWorkerServer).
process.env.EXPO_PUBLIC_POCKETCARE_API_URL = 'http://127.0.0.1:8787'
export {}
