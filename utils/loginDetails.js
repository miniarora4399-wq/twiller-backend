import { UAParser } from "ua-parser-js";

export function getLoginDetails(req) {
  const parsed = new UAParser(req.get("user-agent") || "").getResult();
  const browser = parsed.browser.name === "Edge" ? "Microsoft Edge" : parsed.browser.name || "Unknown";
  const operatingSystem = parsed.os.name || "Unknown";
  // User agents generally cannot distinguish laptops from desktop computers.
  const device = parsed.device.type === "mobile" || parsed.device.type === "tablet"
    ? "Mobile" : parsed.device.type ? "Unknown" : browser === "Unknown" ? "Unknown" : "Desktop";
  return { browser, operatingSystem, device, ipAddress: req.ip || req.socket.remoteAddress || "Unknown" };
}

export function requiresEmailOtp(browser) {
  // Only recognized Microsoft browsers bypass the extra email challenge.
  return !["Microsoft Edge", "IE"].includes(browser);
}
