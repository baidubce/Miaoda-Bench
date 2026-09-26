export const judgeBrowserConfig = {
  browser: {
    launchOptions: { headless: true, chromiumSandbox: false },
    contextOptions: { ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } }
  }
};
