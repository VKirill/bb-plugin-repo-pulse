// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { configSchema } from "../src/modules/settings/index";
import { toast } from "sonner";
import { ru } from "../src/shared/messages";
it("renders Russian analysis-first BB and blocks bulk dispatch in launch preview", async () => {
  document.documentElement.lang = "en";
  document.documentElement.setAttribute("data-pk-lang", "ru");
  const app = await loadPluginApp(() => import("../app"));
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [],
          count: 0,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 100,
        }),
        config: () => configSchema.parse({}),
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    const batch = await slot.findByRole("button", { name: ru.batch });
    expect((batch as HTMLButtonElement).disabled).toBe(false);
    expect(slot.getByRole("heading", { name: ru.title })).toBeTruthy();
    expect(slot.queryByRole("switch", { name: ru.reportOnly })).toBeNull();
    expect(slot.getByText(ru.analysisHint)).toBeTruthy();
    fireEvent.click(slot.getByRole("switch", { name: ru.dryMode }));
    expect((batch as HTMLButtonElement).disabled).toBe(true);
    expect(
      slot.inspection.rpcCalls.some((call: any) => call.method === "batch"),
    ).toBe(false);
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.removeAttribute("data-pk-lang");
  }
});

it("uses the Russian dictionary for BB realtime notifications", async () => {
  document.documentElement.lang = "en";
  document.documentElement.setAttribute("data-pk-lang", "ru");
  const app = await loadPluginApp(() => import("../app"));
  const spy = vi.spyOn(toast, "info");
  const slot = renderSlot(app.appOverlays[0], {});
  try {
    await slot.behavior.emitRealtime("new-items", { count: 2 });
    expect(spy).toHaveBeenCalledWith(`${ru.notification}: 2`);
  } finally {
    slot.lifecycle.unmount();
    spy.mockRestore();
    document.documentElement.removeAttribute("data-pk-lang");
  }
});

it("keeps calm marketplace/bot/disabled groups out of attention and reveals section chooser only on demand", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  const base = {
    number: 1,
    title: "A request",
    author: "VKirill",
    url: "https://github.com/get-bb/marketplace/pull/1",
    updated: "2026-10-16",
    fingerprint: "one",
    closed: false,
  };
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [
            {
              ...base,
              id: "market",
              repo: "VKirill/plugin",
              kind: "marketplace",
              status: "marketplace_waiting",
            },
            {
              ...base,
              id: "gate",
              repo: "VKirill/gate",
              kind: "marketplace",
              status: "maintainer_waiting",
              reason: "maintainerLabel",
            },
            {
              ...base,
              id: "bot",
              repo: "VKirill/bots",
              kind: "pr",
              author: "dependabot[bot]",
              bot: true,
              status: "new",
            },
            {
              ...base,
              id: "disabled",
              repo: "VKirill/agency",
              kind: "ci",
              ignored: true,
              status: "waiting",
            },
          ],
          count: 0,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 10,
        }),
        config: () => configSchema.parse({}),
        routes: () => ({
          sections: [],
          routes: [
            {
              repo: "VKirill/plugin",
              projectId: "p",
              hostId: "h",
              checkoutPath: "/work/plugin",
              folderId: "f",
              label: "Плагины / plugin",
              status: "ready",
            },
          ],
        }),
      },
    },
  );
  try {
    await slot.findByText(ru.empty);
    expect(slot.queryByRole("heading", { name: "VKirill/plugin" })).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: ru.all }));
    await slot.findByText(ru.marketplace_waiting);
    const gateLabel = await slot.findByText(ru.maintainer_waiting);
    expect(
      (gateLabel.closest("tr")?.querySelector("button") as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(slot.queryAllByRole("columnheader")).toHaveLength(0);
    expect(slot.queryAllByRole("combobox")).toHaveLength(0);
    fireEvent.click(slot.getAllByRole("button", { name: ru.editSection })[0]);
    expect(slot.getAllByRole("combobox")).toHaveLength(1);
    fireEvent.click(slot.getByRole("button", { name: ru.bots }));
    expect(slot.getByRole("heading", { name: "VKirill/bots" })).toBeTruthy();
    expect(slot.queryByRole("heading", { name: "VKirill/plugin" })).toBeNull();
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("offers Implement and Decline on a pending analysis and sends the choice to the existing thread", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  const item = {
    id: "pending",
    repo: "owner/plugin",
    kind: "issue",
    number: 1,
    author: "helper",
    title: "Request",
    url: "https://github.com/owner/plugin/issues/1",
    updated: "2026-10-16",
    fingerprint: "one",
    closed: false,
    status: "awaiting_decision",
    threadId: "thr_existing",
  };
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [item],
          count: 1,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 10,
        }),
        config: () => configSchema.parse({}),
        routes: () => ({ sections: [], routes: [] }),
        decide: () => ({ threadId: "thr_existing" }),
      },
    },
  );
  try {
    await slot.findByText(ru.awaiting_decision);
    expect(slot.queryByRole("button", { name: ru.run })).toBeNull();
    expect(slot.getByRole("button", { name: ru.reject })).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: ru.implement }));
    await new Promise((r) => setTimeout(r, 0));
    expect(
      slot.inspection.rpcCalls.some(
        (c: any) =>
          c.method === "decide" &&
          c.input.id === "pending" &&
          c.input.decision === "implement",
      ),
    ).toBe(true);
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("shows the core hourly budget, hides healthy search, and labels only exhausted search", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  let searchRemaining = 29;
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [],
          count: 0,
          lastCheck: "2026-10-17T18:00:00Z",
          errors: [],
          authenticated: true,
          remaining: 4990,
          limits: {
            core: { remaining: 4990, limit: 5000, reset: Date.now() + 3600000 },
            search: {
              remaining: searchRemaining,
              limit: 30,
              reset: Date.now() + 60000,
            },
          },
          nextCheck: "2026-10-18T07:00:00Z",
          timeZone: "Europe/Madrid",
        }),
        config: () => configSchema.parse({}),
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    const label = await slot.findByText(/Осталось запросов API/);
    expect(label.textContent?.replace(/[\s\u00a0\u202f]/g, " ")).toContain(
      "Осталось запросов API: 4 990 из 5 000 в час",
    );
    expect(slot.queryByText(/Лимит поиска исчерпан/)).toBeNull();
    expect(slot.getByTestId("next-check").textContent).toContain(
      "18.10.2026, 09:00:00 · Europe/Madrid",
    );
    searchRemaining = 0;
    await slot.behavior.emitRealtime("changed", {});
    expect(await slot.findByText(/Лимит поиска исчерпан до/)).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: ru.settings }));
    expect(await slot.findByLabelText(ru.scheduleTime)).toHaveProperty(
      "value",
      "09:00",
    );
    expect(slot.getByLabelText(ru.scheduleTimeZone)).toHaveProperty(
      "value",
      "Europe/Madrid",
    );
    expect(slot.queryByLabelText(ru.intervalMinutes)).toBeNull();
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("renders PR check, risk lane, review verdict, and PR group pills", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  const base = {
    repo: "owner/plugin",
    kind: "pr",
    author: "owner",
    title: "Improve the plugin",
    updated: "2026-10-16",
    fingerprint: "one",
    closed: false,
  };
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [
            {
              ...base,
              id: "green-pr",
              number: 7,
              url: "https://github.com/owner/plugin/pull/7",
              status: "waiting",
              prChecksState: "passing",
              riskLane: "green_lane",
              reviewVerdict: "approve_auto",
            },
            {
              ...base,
              id: "yellow-pr",
              number: 8,
              url: "https://github.com/owner/plugin/pull/8",
              status: "awaiting_decision",
              prChecksState: "pending",
              riskLane: "yellow_lane",
              reviewVerdict: "needs_owner",
            },
          ],
          count: 2,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 10,
        }),
        config: () => configSchema.parse({}),
        routes: () => ({
          sections: [
            {
              id: "folder",
              projectId: "project",
              parentId: null,
              name: "plugin",
              path: "/work/plugin",
              hostId: "host",
              kind: "folder",
            },
            {
              id: "grp_pr",
              projectId: "project",
              parentId: "folder",
              name: "PR",
              path: "",
              hostId: "host",
              kind: "group",
            },
          ],
          routes: [
            {
              repo: "owner/plugin",
              projectId: "project",
              hostId: "host",
              checkoutPath: "/work/plugin",
              folderId: "folder",
              label: "plugin",
              status: "ready",
              prGroupId: "grp_pr",
            },
          ],
        }),
      },
    },
  );
  try {
    await slot.findByRole("heading", { name: "owner/plugin" });
    expect(await slot.findByText(ru.prChecksPassing)).toBeTruthy();
    expect(await slot.findByText(ru.prChecksPending)).toBeTruthy();
    expect(await slot.findByText(ru.laneGreen)).toBeTruthy();
    expect(await slot.findByText(ru.laneYellow)).toBeTruthy();
    expect(await slot.findByText(ru.verdictApproveAuto)).toBeTruthy();
    expect(await slot.findByText(ru.verdictNeedsOwner)).toBeTruthy();
    expect(
      await slot.findByText(ru.prGroupReady.replace("{name}", "PR")),
    ).toBeTruthy();
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("renders PR automation settings and saves updated values", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  const initial = configSchema.parse({});
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [],
          count: 0,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 10,
        }),
        config: () => initial,
        save_config: (input: unknown) => input,
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    fireEvent.click(await slot.findByRole("button", { name: ru.settings }));
    const groupName = (await slot.findByLabelText(
      ru.prGroupName,
    )) as HTMLInputElement;
    expect(groupName.value).toBe("PR");
    expect(
      slot.getByRole("switch", { name: ru.prAutomationEnabled }),
    ).toBeTruthy();
    expect(
      slot.getByRole("switch", { name: ru.autoReviewOnGreen }),
    ).toBeTruthy();
    expect(
      slot.getByRole("switch", { name: ru.autoFeedbackOnFailure }),
    ).toBeTruthy();
    expect(
      slot.getByRole("switch", { name: ru.runTestBenchBeforeMerge }),
    ).toBeTruthy();
    expect(slot.getByLabelText(ru.trustedAuthors)).toBeTruthy();
    expect(slot.getByLabelText(ru.protectedPaths)).toBeTruthy();

    fireEvent.change(groupName, { target: { value: "Reviewed PR" } });
    fireEvent.change(slot.getByLabelText(ru.maxAutoMergeChangedLines), {
      target: { value: "123" },
    });
    fireEvent.change(slot.getByLabelText(ru.trustedAuthors), {
      target: { value: "alice\nbob" },
    });
    fireEvent.change(slot.getByLabelText(ru.protectedPaths), {
      target: { value: ".github/workflows/\ncustom/secret.txt" },
    });
    fireEvent.click(slot.getByRole("switch", { name: ru.autoMergeGreenLane }));
    fireEvent.click(slot.getByRole("button", { name: ru.save }));

    await waitFor(() => {
      expect(
        slot.inspection.rpcCalls.some(
          (call: any) => call.method === "save_config",
        ),
      ).toBe(true);
    });
    const saveCall = slot.inspection.rpcCalls.find(
      (call: any) => call.method === "save_config",
    ) as any;
    expect(saveCall.input.prAutomation).toMatchObject({
      prGroupName: "Reviewed PR",
      autoMergeGreenLane: false,
      autoReviewOnGreen: true,
      autoFeedbackOnFailure: true,
      runTestBenchBeforeMerge: true,
      trustedAuthors: ["alice", "bob"],
      maxAutoMergeChangedLines: 123,
      protectedPaths: [".github/workflows/", "custom/secret.txt"],
      reviewStrategy: "closure_first",
    });
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("renders review strategy label and PR structured findings pills for open and resolved blockers", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [
            {
              id: "pr-open",
              repo: "VKirill/plugin",
              kind: "pr",
              number: 11,
              author: "alice",
              title: "Open findings PR",
              url: "https://github.com/VKirill/plugin/pull/11",
              updated: "2026-12-11T10:00:00Z",
              fingerprint: "fp-open",
              closed: false,
              status: "waiting",
              reviewVerdict: "request_changes",
              reviewFindings: [
                {
                  id: "aaa111bbb222",
                  source: "code",
                  text: "Fix null check",
                  status: "open",
                },
                {
                  id: "ccc333ddd444",
                  source: "security",
                  text: "Validate path",
                  status: "resolved",
                },
              ],
            },
            {
              id: "pr-closed",
              repo: "VKirill/plugin",
              kind: "pr",
              number: 12,
              author: "bob",
              title: "Closed findings PR",
              url: "https://github.com/VKirill/plugin/pull/12",
              updated: "2026-12-11T10:05:00Z",
              fingerprint: "fp-closed",
              closed: false,
              status: "new",
              reviewVerdict: "approve_auto",
              reviewFindings: [
                {
                  id: "eee555fff666",
                  source: "code",
                  text: "Fixed",
                  status: "resolved",
                },
                {
                  id: "777888999000",
                  source: "security",
                  text: "Fixed",
                  status: "resolved",
                },
              ],
            },
          ],
          count: 1,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 100,
        }),
        config: () => configSchema.parse({}),
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    fireEvent.click(await slot.findByRole("button", { name: ru.all }));
    await slot.findByText("Открыто блокеров: 1");
    await slot.findByText("Все блокеры закрыты (2)");
    fireEvent.click(slot.getByRole("button", { name: ru.settings }));
    await slot.findByLabelText(ru.reviewStrategy);
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});
