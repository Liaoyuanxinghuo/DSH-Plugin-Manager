import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import { api } from "./api";

const mockInvoke = vi.mocked(invoke);

describe("官方自带插件 API 封装", () => {
  beforeEach(() => {
    mockInvoke.mockClear();
  });

  it("listOfficialPlugins 调用 list_official_plugins 并透传来源目录", async () => {
    mockInvoke.mockResolvedValueOnce([] as never);
    await api.listOfficialPlugins("global", "web", "C:\\Users\\test\\.dsh\\profiles");
    expect(mockInvoke).toHaveBeenCalledWith("list_official_plugins", {
      envId: "global",
      profile: "web",
      profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
    });
  });

  it("setOfficialPluginEnabled 调用 set_official_plugin_enabled_cmd", async () => {
    mockInvoke.mockResolvedValueOnce(null as never);
    await api.setOfficialPluginEnabled(
      "global",
      "web",
      "C:\\Users\\test\\.dsh\\profiles",
      "timer",
      "@deepseek-ai/cordis-plugin-timer",
      false,
    );
    expect(mockInvoke).toHaveBeenCalledWith("set_official_plugin_enabled_cmd", {
      envId: "global",
      profile: "web",
      profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      rowId: "timer",
      moduleName: "@deepseek-ai/cordis-plugin-timer",
      enabled: false,
    });
  });

  it("setOfficialBundleEnabled 调用 set_official_bundle_enabled_cmd", async () => {
    mockInvoke.mockResolvedValueOnce(null as never);
    await api.setOfficialBundleEnabled(
      "global",
      "web",
      "C:\\Users\\test\\.dsh\\profiles",
      "@deepseek-ai/dsh-experimental-auto-review",
      true,
    );
    expect(mockInvoke).toHaveBeenCalledWith("set_official_bundle_enabled_cmd", {
      envId: "global",
      profile: "web",
      profilesDirStr: "C:\\Users\\test\\.dsh\\profiles",
      bundle: "@deepseek-ai/dsh-experimental-auto-review",
      enabled: true,
    });
  });
});
