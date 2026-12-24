export async function launchTestChromium(chromium, options = {}, profileDirectory) {
  const executablePath = process.env.AGENT_HUB_TEST_CHROMIUM_EXECUTABLE;
  const launchOptions = {
    ...options,
    ...(executablePath ? { executablePath } : { channel: "chromium" }),
  };
  try {
    return await (profileDirectory
      ? chromium.launchPersistentContext(profileDirectory, launchOptions)
      : chromium.launch(launchOptions));
  } catch (error) {
    if (/executable doesn't exist at/iu.test(error?.message ?? "")) {
      throw new Error("Chromium executable is unavailable.", { cause: error });
    }
    throw error;
  }
}
