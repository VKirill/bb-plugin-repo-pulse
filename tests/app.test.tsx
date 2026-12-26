// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { configSchema } from "../src/modules/settings/index";
import { toast } from "sonner";
import { en, ru } from "../src/shared/messages";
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
    expect(slot.getByText(ru.autoModeHint)).toBeTruthy();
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

it("renders PR check, review verdict, and PR group pills without legacy risk lane pills", async () => {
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
    expect(slot.queryByText("Зелёный коридор")).toBeNull();
    expect(slot.queryByText("Нужно одобрение")).toBeNull();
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

it("renders simplified PR automation settings, omits removed controls, and saves updated values", async () => {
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

    // Removed controls must not exist
    expect(document.getElementById("rp-pr-autoMergeGreenLane")).toBeNull();
    expect(
      document.getElementById("rp-pr-allowUntrustedGreenLane"),
    ).toBeNull();
    expect(document.getElementById("rp-pr-autoFixMainFailures")).toBeNull();
    expect(
      document.getElementById("rp-max-auto-merge-changed-lines"),
    ).toBeNull();
    expect(document.getElementById("rp-review-strategy")).toBeNull();

    // New simplified pipeline numeric inputs render with defaults
    expect(
      (slot.getByLabelText(ru.dailyModelRunsLimit) as HTMLInputElement).value,
    ).toBe("20");
    expect(
      (slot.getByLabelText(ru.authorReminderHours) as HTMLInputElement).value,
    ).toBe("24");
    expect(
      (slot.getByLabelText(ru.authorTakeoverHours) as HTMLInputElement).value,
    ).toBe("48");
    expect(
      (slot.getByLabelText(ru.maxTakeoverRounds) as HTMLInputElement).value,
    ).toBe("2");

    fireEvent.change(groupName, { target: { value: "Reviewed PR" } });
    fireEvent.change(slot.getByLabelText(ru.dailyModelRunsLimit), {
      target: { value: "35" },
    });
    fireEvent.change(slot.getByLabelText(ru.authorReminderHours), {
      target: { value: "12" },
    });
    fireEvent.change(slot.getByLabelText(ru.authorTakeoverHours), {
      target: { value: "72" },
    });
    fireEvent.change(slot.getByLabelText(ru.maxTakeoverRounds), {
      target: { value: "4" },
    });
    fireEvent.change(slot.getByLabelText(ru.trustedAuthors), {
      target: { value: "alice\nbob" },
    });
    fireEvent.change(slot.getByLabelText(ru.protectedPaths), {
      target: { value: ".github/workflows/\ncustom/secret.txt" },
    });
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
      autoReviewOnGreen: true,
      autoFeedbackOnFailure: true,
      runTestBenchBeforeMerge: true,
      dailyModelRunsLimit: 35,
      authorReminderHours: 12,
      authorTakeoverHours: 72,
      maxTakeoverRounds: 4,
      trustedAuthors: ["alice", "bob"],
      protectedPaths: [".github/workflows/", "custom/secret.txt"],
    });
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("renders PR structured findings pills for open and resolved blockers", async () => {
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
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("renders daily budget paused banner and calls resume_daily_budget on Continue today", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  const toastSuccess = vi.spyOn(toast, "success");
  const toastWarning = vi.spyOn(toast, "warning");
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
          modelBudget: {
            date: "2026-12-26",
            used: 20,
            limit: 20,
            effectiveLimit: 20,
            paused: true,
          },
        }),
        config: () => configSchema.parse({}),
        routes: () => ({ sections: [], routes: [] }),
        resume_daily_budget: () => ({
          date: "2026-12-26",
          used: 20,
          limit: 20,
          effectiveLimit: 30,
          paused: false,
        }),
      },
    },
  );
  const overlay = renderSlot(app.appOverlays[0], {});
  try {
    const statusPill = await slot.findByTestId("daily-budget-status");
    expect(statusPill.textContent).toBe(
      ru.dailyBudgetStatus.replace("{used}", "20").replace("{limit}", "20"),
    );
    const banner = await slot.findByTestId("daily-budget-banner");
    expect(banner.textContent).toContain(
      ru.budgetReachedHint.replace("{used}", "20").replace("{limit}", "20"),
    );
    const resumeButton = slot.getByRole("button", {
      name: ru.resumeDailyBudget,
    });
    fireEvent.click(resumeButton);
    await waitFor(() => {
      expect(
        slot.inspection.rpcCalls.some(
          (call: any) => call.method === "resume_daily_budget",
        ),
      ).toBe(true);
    });
    expect(toastSuccess).toHaveBeenCalledWith(
      ru.budgetResumed.replace("{limit}", "30"),
    );

    await overlay.behavior.emitRealtime("budget-reached", {
      used: 20,
      effectiveLimit: 20,
      date: "2026-12-26",
    });
    expect(toastWarning).toHaveBeenCalledWith(
      ru.budgetReachedHint.replace("{used}", "20").replace("{limit}", "20"),
    );
  } finally {
    overlay.lifecycle.unmount();
    slot.lifecycle.unmount();
    toastSuccess.mockRestore();
    toastWarning.mockRestore();
    document.documentElement.lang = "en";
  }
});

it("renders SHA-pinned Approve merge button for protected external PRs and calls approve_protected_merge", async () => {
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
              id: "pr-protected",
              repo: "VKirill/plugin",
              kind: "pr",
              number: 42,
              author: "external-contributor",
              title: "Update CI workflow",
              url: "https://github.com/VKirill/plugin/pull/42",
              updated: "2026-12-26T00:00:00Z",
              fingerprint: "fp-protected",
              closed: false,
              status: "awaiting_decision",
              reviewVerdict: "approve_auto",
              headSha: "deadbeef1234567890",
              riskReasons: ["protectedPath:.github/workflows/ci.yml"],
            },
            {
              id: "pr-unprotected",
              repo: "VKirill/plugin",
              kind: "pr",
              number: 43,
              author: "external-contributor",
              title: "Regular PR",
              url: "https://github.com/VKirill/plugin/pull/43",
              updated: "2026-12-26T00:01:00Z",
              fingerprint: "fp-unprotected",
              closed: false,
              status: "awaiting_decision",
              reviewVerdict: "approve_auto",
              headSha: "cafebabe00001111",
              riskReasons: [],
            },
          ],
          count: 2,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 100,
        }),
        config: () => configSchema.parse({}),
        routes: () => ({ sections: [], routes: [] }),
        approve_protected_merge: (input: { id: string; headSha: string }) => ({
          id: input.id,
          repo: "VKirill/plugin",
          kind: "pr",
          number: 42,
          author: "external-contributor",
          title: "Update CI workflow",
          url: "https://github.com/VKirill/plugin/pull/42",
          updated: "2026-12-26T00:00:00Z",
          fingerprint: "fp-protected",
          closed: false,
          status: "awaiting_decision",
          reviewVerdict: "approve_auto",
          headSha: input.headSha,
          ownerApprovedMergeSha: input.headSha,
        }),
      },
    },
  );
  try {
    const approveButtons = await slot.findAllByRole("button", {
      name: ru.approveProtectedMerge,
    });
    expect(approveButtons).toHaveLength(1);
    fireEvent.click(approveButtons[0]);
    await waitFor(() => {
      expect(
        slot.inspection.rpcCalls.some(
          (call: any) =>
            call.method === "approve_protected_merge" &&
            call.input.id === "pr-protected" &&
            call.input.headSha === "deadbeef1234567890",
        ),
      ).toBe(true);
    });
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("renders failed release banner and Retry release button on repository header even under active filter", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  const toastSuccess = vi.spyOn(toast, "success");
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [
            {
              id: "pr-failed-release",
              repo: "VKirill/plugin",
              kind: "pr",
              number: 55,
              author: "alice",
              title: "fix: flaky build",
              url: "https://github.com/VKirill/plugin/pull/55",
              updated: "2026-12-26T00:00:00Z",
              fingerprint: "fp-failed-release",
              closed: true,
              status: "waiting",
              mergedAt: "2026-12-26T00:00:00Z",
              mergeCommitSha: "merge_sha_55",
              releaseFailedStep: "test_bench",
              releaseFailedError: "macos failed",
            },
          ],
          count: 0,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 100,
        }),
        config: () => configSchema.parse({}),
        routes: () => ({ sections: [], routes: [] }),
        retry_release: () => ({
          status: "released",
          version: "1.2.4",
        }),
      },
    },
  );
  try {
    await slot.findByRole("heading", { name: "VKirill/plugin" });
    const banner = await slot.findByTestId("release-failed-VKirill/plugin");
    expect(banner.textContent).toContain(
      ru.releaseFailed
        .replace("{step}", "test_bench")
        .replace("{error}", "macos failed"),
    );
    const retryButton = slot.getByRole("button", { name: ru.retryRelease });
    fireEvent.click(retryButton);
    await waitFor(() => {
      expect(
        slot.inspection.rpcCalls.some(
          (call: any) =>
            call.method === "retry_release" &&
            call.input.repo === "VKirill/plugin",
        ),
      ).toBe(true);
    });
    expect(toastSuccess).toHaveBeenCalledWith(
      ru.releaseRetried.replace("{version}", "1.2.4"),
    );
  } finally {
    slot.lifecycle.unmount();
    toastSuccess.mockRestore();
    document.documentElement.lang = "en";
  }
});

it("shows conflict badge with wrapping pills and mode-specific captions in RU and EN", async () => {
  const conflictedItem = {
    id: "VKirill/plugin:pr:51",
    repo: "VKirill/plugin",
    kind: "pr",
    number: 51,
    author: "alice",
    title: "Conflicted PR",
    url: "https://github.com/VKirill/plugin/pull/51",
    updated: "2026-12-26T00:00:00Z",
    fingerprint: "fp-51",
    status: "waiting",
    closed: false,
    mergeable: false,
    mergeableState: "dirty",
    prChecksState: "passing",
  };

  // RU manual / analysis-only mode (even if automatic=true while prAutomation.enabled=false)
  document.documentElement.lang = "ru";
  const app = await loadPluginApp(() => import("../app"));
  const manualSlot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [conflictedItem],
          count: 1,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 100,
        }),
        config: () =>
          configSchema.parse({
            automatic: true,
            prAutomation: { enabled: false },
          }),
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    await manualSlot.findByText(ru.analysisHint);
    const conflictPill = await manualSlot.findByText(ru.prMergeConflict);
    expect(conflictPill.parentElement?.className).toContain("flex-wrap");
  } finally {
    manualSlot.lifecycle.unmount();
  }

  // EN automatic mode
  document.documentElement.lang = "en";
  const autoSlot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [conflictedItem],
          count: 1,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 100,
        }),
        config: () =>
          configSchema.parse({
            automatic: false,
            prAutomation: { enabled: true },
          }),
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    await autoSlot.findByText(en.autoModeHint);
    expect(await autoSlot.findByText(en.prMergeConflict)).toBeTruthy();
  } finally {
    autoSlot.lifecycle.unmount();
  }
});
