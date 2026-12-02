export async function checkSmokeHttp(service, request = fetch, hosted = false) {
  if (service === "control-api") {
    const response = await request("http://127.0.0.1:3001/health/ready");
    if (!response.ok) throw new Error("Control API is not ready");
    return;
  }
  if (service !== "portal")
    throw new Error("Unknown Docker smoke HTTP service");

  const origin = "http://127.0.0.1:3000";
  const health = await request(origin + "/api/health");
  if (!health.ok) throw new Error("Portal is unhealthy");
  const [publicResponse, appResponse] = await Promise.all([
    request(origin + "/"),
    request(origin + "/app", hosted ? { redirect: "manual" } : undefined),
  ]);
  const [publicBody, appBody] = await Promise.all([
    publicResponse.text(),
    appResponse.text(),
  ]);
  if (!publicResponse.ok || !publicBody.includes('<h1 id="marketing-title"')) {
    throw new Error("Public site did not render");
  }
  if (hosted) {
    const redirect = appResponse.headers.get("location");
    if (appResponse.status < 300 || appResponse.status >= 400 || !redirect) throw new Error("Portal did not require sign-in");
    return;
  }
  if (
    !appResponse.ok ||
    !appBody.includes("<title>Operational overview · WasalX</title>") ||
    !appBody.includes("Operational overview")
  ) {
    throw new Error("Portal application shell did not render");
  }
}

// The smoke script streams this module into the target container over stdin.
if (process.argv[1] === "-") await checkSmokeHttp(process.argv[2]);
