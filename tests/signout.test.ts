import { describe, expect, it } from "vitest";
import { POST } from "@/app/api/auth/signout/route";

describe("sign out on this device", () => {
  const post = (site?: string) => POST(new Request("http://localhost/api/auth/signout", { method: "POST", headers: site ? { "sec-fetch-site": site } : {} }));

  it("signs out from the app's own Settings, but not from a form on another site", async () => {
    for (const site of ["same-origin", undefined]) {
      const res = await post(site);
      expect(res.headers.get("location")).toMatch(/\/unlock$/);
      expect(res.headers.get("set-cookie")).toMatch(/Max-Age=0/i);
    }
    const res = await post("cross-site");
    expect(res.headers.get("location")).toMatch(/\/$/);
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});
