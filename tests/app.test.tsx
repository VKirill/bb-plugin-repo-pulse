// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { fireEvent, waitFor, within } from "@testing-library/react";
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
    fireEvent.click(await slot.findByTestId("toggle-details"));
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
    fireEvent.click(await slot.findByTestId("toggle-details"));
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
        decide: () => ({
          threadId: "thr_existing",
          status: "implementing",
          action: "thread_continued",
        }),
      },
    },
  );
  try {
    fireEvent.click(await slot.findByTestId("toggle-details"));
    const detailsPanel = await slot.findByTestId("details-panel");
    await within(detailsPanel).findByText(ru.awaiting_decision);
    expect(
      within(detailsPanel).queryByRole("button", { name: ru.run }),
    ).toBeNull();
    expect(
      within(detailsPanel).getByRole("button", { name: ru.reject }),
    ).toBeTruthy();
    fireEvent.click(
      within(detailsPanel).getByRole("button", { name: ru.implement }),
    );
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
    fireEvent.click(await slot.findByTestId("toggle-details"));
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
    const simpleSettings = await slot.findByTestId("simple-settings");
    expect(
      await within(simpleSettings).findByLabelText(ru.scheduleTime),
    ).toHaveProperty("value", "09:00");
    const specialistDetails = (await slot.findByTestId(
      "specialist-settings",
    )) as HTMLDetailsElement;
    specialistDetails.open = true;
    expect(
      within(specialistDetails).getByLabelText(ru.scheduleTimeZone),
    ).toHaveProperty("value", "Europe/Madrid");
    expect(
      within(specialistDetails).queryByLabelText(ru.intervalMinutes),
    ).toBeNull();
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
    fireEvent.click(await slot.findByTestId("toggle-details"));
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
    const specialistDetails = (await slot.findByTestId(
      "specialist-settings",
    )) as HTMLDetailsElement;
    specialistDetails.open = true;
    const specialist = within(specialistDetails);
    const groupName = (await specialist.findByLabelText(
      ru.prGroupName,
    )) as HTMLInputElement;
    expect(groupName.value).toBe("PR");
    expect(
      specialist.getByRole("switch", { name: ru.prAutomationEnabled }),
    ).toBeTruthy();
    expect(
      specialist.getByRole("switch", { name: ru.autoReviewOnGreen }),
    ).toBeTruthy();
    expect(
      specialist.getByRole("switch", { name: ru.autoFeedbackOnFailure }),
    ).toBeTruthy();
    expect(
      specialist.getByRole("switch", { name: ru.runTestBenchBeforeMerge }),
    ).toBeTruthy();
    expect(specialist.getByLabelText(ru.trustedAuthors)).toBeTruthy();
    expect(specialist.getByLabelText(ru.protectedPaths)).toBeTruthy();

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
      (specialist.getByLabelText(ru.dailyModelRunsLimit) as HTMLInputElement)
        .value,
    ).toBe("20");
    expect(
      (specialist.getByLabelText(ru.authorReminderHours) as HTMLInputElement)
        .value,
    ).toBe("24");
    expect(
      (specialist.getByLabelText(ru.authorTakeoverHours) as HTMLInputElement)
        .value,
    ).toBe("48");
    expect(
      (specialist.getByLabelText(ru.maxTakeoverRounds) as HTMLInputElement)
        .value,
    ).toBe("2");

    fireEvent.change(groupName, { target: { value: "Reviewed PR" } });
    fireEvent.change(specialist.getByLabelText(ru.dailyModelRunsLimit), {
      target: { value: "35" },
    });
    fireEvent.change(specialist.getByLabelText(ru.authorReminderHours), {
      target: { value: "12" },
    });
    fireEvent.change(specialist.getByLabelText(ru.authorTakeoverHours), {
      target: { value: "72" },
    });
    fireEvent.change(specialist.getByLabelText(ru.maxTakeoverRounds), {
      target: { value: "4" },
    });
    fireEvent.change(specialist.getByLabelText(ru.trustedAuthors), {
      target: { value: "alice\nbob" },
    });
    fireEvent.change(specialist.getByLabelText(ru.protectedPaths), {
      target: { value: ".github/workflows/\ncustom/secret.txt" },
    });
    fireEvent.click(specialist.getByRole("button", { name: ru.save }));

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
    fireEvent.click(await slot.findByTestId("toggle-details"));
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
    const banner = await slot.findByTestId("daily-budget-banner");
    expect(banner.textContent).toContain(
      ru.budgetReachedHint.replace("{used}", "20").replace("{limit}", "20"),
    );
    fireEvent.click(await slot.findByTestId("toggle-details"));
    const statusPill = await slot.findByTestId("daily-budget-status");
    expect(statusPill.textContent).toBe(
      ru.dailyBudgetStatus.replace("{used}", "20").replace("{limit}", "20"),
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
    fireEvent.click(await slot.findByTestId("toggle-details"));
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
    const banner = await slot.findByTestId("release-failed-VKirill/plugin");
    expect(banner.textContent).toContain(
      ru.releaseFailed
        .replace("{step}", "test_bench")
        .replace("{error}", "macos failed"),
    );
    const retryButton = within(banner).getByRole("button", {
      name: ru.retryRelease,
    });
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
    fireEvent.click(await slot.findByTestId("toggle-details"));
    await slot.findByRole("heading", { name: "VKirill/plugin" });
    expect(
      await slot.findByTestId("details-release-failed-VKirill/plugin"),
    ).toBeTruthy();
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
    fireEvent.click(await manualSlot.findByTestId("toggle-details"));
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
    fireEvent.click(await autoSlot.findByTestId("toggle-details"));
    await autoSlot.findByText(en.autoModeHint);
    expect(await autoSlot.findByText(en.prMergeConflict)).toBeTruthy();
  } finally {
    autoSlot.lifecycle.unmount();
  }
});

const FORBIDDEN_MAIN_RU_RE =
  /\bPR\b|\bCI\b|\bcheckout\b|ревью|блокер|коммит/iu;

it("renders clean Russian owner decision card with zero forbidden words and <= 2 primary buttons, hiding waiting PRs and CI failures", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  const pr52 = {
    id: "VKirill/bb-plugin-project-folders:pr:52",
    repo: "VKirill/bb-plugin-project-folders",
    kind: "pr",
    number: 52,
    author: "Karatt",
    title: "feat: inline group renaming in project folders",
    url: "https://github.com/VKirill/bb-plugin-project-folders/pull/52",
    updated: "2026-12-26T10:00:00Z",
    fingerprint: "fp-52",
    closed: false,
    status: "awaiting_decision",
    headSha: "1234567890abcdef",
    threadId: "thr_52",
    ownerSummary: {
      forSha: "1234567890abcdef",
      whatChangesRu: "Добавляет переименование групп прямо в списке проектов.",
      whyAskRu:
        "Нужно решить, встраивать ли эту возможность в плагин или оставить отдельно.",
      recommendation: "reject",
      recommendationReasonRu:
        "Для этого уже есть отдельный плагин, поэтому лучше не дублировать.",
      rejectReasonRu: "Лучше оставить переименование отдельным плагином.",
      rejectReplyEn:
        "Thanks @Karatt! We prefer to keep renaming as a separate plugin.",
    },
  };
  const pr51Waiting = {
    id: "VKirill/bb-plugin-project-folders:pr:51",
    repo: "VKirill/bb-plugin-project-folders",
    kind: "pr",
    number: 51,
    author: "alice",
    title: "fix: drag and drop PR",
    url: "https://github.com/VKirill/bb-plugin-project-folders/pull/51",
    updated: "2026-12-26T09:00:00Z",
    fingerprint: "fp-51",
    closed: false,
    status: "waiting",
  };
  const ciFailure = {
    id: "VKirill/bb-aif-helper:ci:90",
    repo: "VKirill/bb-aif-helper",
    kind: "ci",
    number: 90,
    author: "github-actions",
    bot: true,
    title: "CI / ubuntu failure",
    url: "https://github.com/VKirill/bb-aif-helper/actions/runs/90",
    updated: "2026-12-26T08:00:00Z",
    fingerprint: "fp-ci-90",
    closed: false,
    status: "new",
  };

  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [pr52, pr51Waiting, ciFailure],
          count: 1,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 4500,
          pluginNames: {
            "VKirill/bb-plugin-project-folders": "Проекты и разделы",
          },
        }),
        config: () =>
          configSchema.parse({ projectId: "proj_1", hostId: "host_1" }),
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    const card = await slot.findByTestId(`owner-card-${pr52.id}`);
    expect(slot.queryByTestId(`owner-card-${pr51Waiting.id}`)).toBeNull();
    expect(slot.queryByTestId(`owner-card-${ciFailure.id}`)).toBeNull();
    expect(slot.queryByText("bb-aif-helper")).toBeNull();
    expect(slot.queryByText("fix: drag and drop PR")).toBeNull();

    expect(within(card).getByText("Проекты и разделы")).toBeTruthy();
    expect(within(card).getByText("Предложил @Karatt")).toBeTruthy();
    expect(
      within(card).getByText(
        "Добавляет переименование групп прямо в списке проектов.",
      ),
    ).toBeTruthy();
    expect(
      within(card).getByText(
        "Нужно решить, встраивать ли эту возможность в плагин или оставить отдельно.",
      ),
    ).toBeTruthy();
    expect(within(card).getByText("Совет системы: отклонить")).toBeTruthy();

    // <= 2 primary buttons while per-card "Подробнее" is collapsed
    const cardButtons = within(card).getAllByRole("button");
    expect(cardButtons.length).toBeLessThanOrEqual(2);
    expect(cardButtons.map((b) => b.textContent)).toEqual([
      ru.ownerAccept,
      ru.ownerReject,
    ]);

    // Zero forbidden words anywhere on the main screen
    expect(document.body.textContent ?? "").not.toMatch(FORBIDDEN_MAIN_RU_RE);

    // Expanding per-card "Подробнее" reveals GitHub link, agent chat button, and technical details
    fireEvent.click(within(card).getByText(ru.ownerDetails));
    expect(await within(card).findByText(ru.ownerTechDetails)).toBeTruthy();
    expect(within(card).getByText(ru.open)).toBeTruthy();
    expect(
      within(card).getByRole("button", { name: ru.ownerOpenChat }),
    ).toBeTruthy();
    expect(
      within(card).getByText("feat: inline group renaming in project folders"),
    ).toBeTruthy();
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("renders empty owner state with automated-in-progress counter", async () => {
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
              id: "auto-1",
              repo: "VKirill/bb-plugin-a",
              kind: "pr",
              number: 1,
              author: "alice",
              title: "PR 1",
              url: "https://github.com/VKirill/bb-plugin-a/pull/1",
              updated: "2026-12-26T10:00:00Z",
              fingerprint: "fp1",
              closed: false,
              status: "waiting",
            },
            {
              id: "auto-2",
              repo: "VKirill/bb-plugin-b",
              kind: "pr",
              number: 2,
              author: "bob",
              title: "PR 2",
              url: "https://github.com/VKirill/bb-plugin-b/pull/2",
              updated: "2026-12-26T10:01:00Z",
              fingerprint: "fp2",
              closed: false,
              status: "analysis",
            },
          ],
          count: 0,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 4500,
        }),
        config: () =>
          configSchema.parse({ projectId: "proj_1", hostId: "host_1" }),
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    const empty = await slot.findByTestId("owner-empty-state");
    expect(within(empty).getByText("От вас ничего не требуется")).toBeTruthy();
    expect(
      within(empty).getByText("Система сама ведёт 2 предложения"),
    ).toBeTruthy();
    expect(document.body.textContent ?? "").not.toMatch(FORBIDDEN_MAIN_RU_RE);
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("shows honest missing-summary fallback instead of raw English PR title", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  const rawTitle = "chore: refactor internal AST parser pipeline";
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [
            {
              id: "missing-summary",
              repo: "VKirill/bb-plugin-demo",
              kind: "pr",
              number: 15,
              author: "dev",
              title: rawTitle,
              url: "https://github.com/VKirill/bb-plugin-demo/pull/15",
              updated: "2026-12-26T10:00:00Z",
              fingerprint: "fp-15",
              closed: false,
              status: "awaiting_decision",
            },
          ],
          count: 1,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 4500,
        }),
        config: () =>
          configSchema.parse({ projectId: "proj_1", hostId: "host_1" }),
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    const card = await slot.findByTestId("owner-card-missing-summary");
    expect(within(card).getByText("Описание ещё не готово")).toBeTruthy();
    expect(within(card).queryByText(rawTitle)).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(FORBIDDEN_MAIN_RU_RE);

    // Clicking Reject when description is not ready requires entering a reason (empty textarea + disabled send)
    fireEvent.click(within(card).getByRole("button", { name: ru.ownerReject }));
    const textarea = (await slot.findByLabelText(
      ru.rejectReasonLabel,
    )) as HTMLTextAreaElement;
    expect(textarea.value).toBe("");
    const sendBtn = slot.getByRole("button", {
      name: ru.rejectSendAndClose,
    }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
    fireEvent.change(textarea, {
      target: { value: "Сейчас эта функция не нужна в этом плагине." },
    });
    expect(sendBtn.disabled).toBe(false);
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("renders plain-language Russian risk explanation for protected paths with zero forbidden words", async () => {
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
              id: "protected-card",
              repo: "VKirill/bb-plugin-demo",
              kind: "pr",
              number: 44,
              author: "external",
              title: "Update workflow and deps",
              url: "https://github.com/VKirill/bb-plugin-demo/pull/44",
              updated: "2026-12-26T10:00:00Z",
              fingerprint: "fp-44",
              closed: false,
              status: "awaiting_decision",
              reviewVerdict: "approve_auto",
              headSha: "abcdef123456",
              riskReasons: [
                "protectedPath:.github/workflows/ci.yml",
                "protectedPath:package.json",
              ],
            },
          ],
          count: 1,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 4500,
        }),
        config: () =>
          configSchema.parse({ projectId: "proj_1", hostId: "host_1" }),
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    const card = await slot.findByTestId("owner-card-protected-card");
    expect(card.textContent).toContain("автоматические проверки");
    expect(card.textContent).toContain("список библиотек");
    expect(document.body.textContent ?? "").not.toMatch(FORBIDDEN_MAIN_RU_RE);
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("handles Reject dialog: pre-fills Russian reason, preserves edited text on rejectTranslateFailed, and submits on retry", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  let shouldFail = true;
  const pr52 = {
    id: "VKirill/bb-plugin-project-folders:pr:52",
    repo: "VKirill/bb-plugin-project-folders",
    kind: "pr",
    number: 52,
    author: "Karatt",
    title: "feat: rename groups",
    url: "https://github.com/VKirill/bb-plugin-project-folders/pull/52",
    updated: "2026-12-26T10:00:00Z",
    fingerprint: "fp-52",
    closed: false,
    status: "awaiting_decision",
    headSha: "1234567890",
    ownerSummary: {
      forSha: "1234567890",
      whatChangesRu: "Добавляет переименование групп.",
      whyAskRu: "Может дублировать отдельный плагин.",
      recommendation: "reject",
      recommendationReasonRu: "Лучше оставить отдельным плагином.",
      rejectReasonRu: "Лучше оставить переименование отдельным плагином.",
      rejectReplyEn: "Thanks! Better kept as a separate plugin.",
    },
  };
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [pr52],
          count: 1,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 4500,
          pluginNames: {
            "VKirill/bb-plugin-project-folders": "Проекты и разделы",
          },
        }),
        config: () =>
          configSchema.parse({ projectId: "proj_1", hostId: "host_1" }),
        routes: () => ({ sections: [], routes: [] }),
        decide: () => {
          if (shouldFail) throw new Error("rejectTranslateFailed");
          return { threadId: null, status: "rejected", action: "rejected" };
        },
      },
    },
  );
  try {
    const card = await slot.findByTestId(`owner-card-${pr52.id}`);
    fireEvent.click(within(card).getByRole("button", { name: ru.ownerReject }));

    const textarea = (await slot.findByLabelText(
      ru.rejectReasonLabel,
    )) as HTMLTextAreaElement;
    expect(textarea.value).toBe(
      "Лучше оставить переименование отдельным плагином.",
    );

    const editedText =
      "Спасибо за идею, но мы сделаем переименование в отдельном плагине.";
    fireEvent.change(textarea, { target: { value: editedText } });

    // First attempt fails translation -> dialog stays open, shows error, preserves edited text
    fireEvent.click(
      slot.getByRole("button", { name: ru.rejectSendAndClose }),
    );
    const alert = await slot.findByRole("alert");
    expect(alert.textContent).toContain(ru.rejectTranslateFailed);
    expect(
      (slot.getByLabelText(ru.rejectReasonLabel) as HTMLTextAreaElement).value,
    ).toBe(editedText);

    // Retry succeeds -> calls decide with editedText and closes dialog
    shouldFail = false;
    fireEvent.click(
      slot.getByRole("button", { name: ru.rejectSendAndClose }),
    );
    await waitFor(() => {
      expect(slot.queryByLabelText(ru.rejectReasonLabel)).toBeNull();
    });
    expect(
      slot.inspection.rpcCalls.some(
        (c: any) =>
          c.method === "decide" &&
          c.input.id === pr52.id &&
          c.input.decision === "reject" &&
          c.input.note === editedText,
      ),
    ).toBe(true);
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("renders post-action live statuses in Recent decisions across reload", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  const nowIso = new Date().toISOString();
  const base = {
    repo: "VKirill/bb-plugin-demo",
    kind: "pr",
    author: "Karatt",
    title: "Demo",
    url: "https://github.com/VKirill/bb-plugin-demo/pull/1",
    updated: nowIso,
    fingerprint: "fp",
    ownerActedAt: nowIso,
  };
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [
            { ...base, id: "s1", number: 1, status: "analysis", closed: false },
            {
              ...base,
              id: "s2",
              number: 2,
              status: "implementing",
              closed: false,
            },
            {
              ...base,
              id: "s3",
              number: 3,
              status: "waiting",
              closed: true,
              mergedAt: nowIso,
              mergeCommitSha: "m3",
            },
            {
              ...base,
              id: "s4",
              number: 4,
              status: "done",
              closed: true,
              releasedVersion: "0.27.0",
            },
            { ...base, id: "s5", number: 5, status: "rejected", closed: true },
          ],
          count: 0,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 4500,
        }),
        config: () =>
          configSchema.parse({ projectId: "proj_1", hostId: "host_1" }),
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    const recent = await slot.findByTestId("owner-recent-decisions");
    expect(within(recent).getByText("Принято, проверяем код")).toBeTruthy();
    expect(within(recent).getByText("Вносим правки")).toBeTruthy();
    expect(within(recent).getByText("Выпускаем обновление")).toBeTruthy();
    expect(within(recent).getByText("Выпущено в версии 0.27.0")).toBeTruthy();
    expect(
      within(recent).getByText("Отклонено, ответ отправлен автору"),
    ).toBeTruthy();
    expect(document.body.textContent ?? "").not.toMatch(FORBIDDEN_MAIN_RU_RE);
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("shows simplified top settings card while preserving custom intervalMinutes and all specialist fields on save", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  const initial = configSchema.parse({
    projectId: "proj_1",
    hostId: "host_1",
    schedule: { mode: "frequent", timeZone: "Europe/Madrid" },
    intervalMinutes: 45,
    checkouts: { "VKirill/bb-plugin-demo": "/work/demo" },
    prompt: "Custom specialist prompt",
    prAutomation: {
      enabled: true,
      dailyModelRunsLimit: 33,
      protectedPaths: [".github/workflows/", "package.json"],
    },
  });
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
          remaining: 4500,
        }),
        config: () => initial,
        save_config: (input: unknown) => input,
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    fireEvent.click(await slot.findByRole("button", { name: ru.settings }));
    const simpleCard = await slot.findByTestId("simple-settings");
    const specialistDetails = (await slot.findByTestId(
      "specialist-settings",
    )) as HTMLDetailsElement;
    expect(specialistDetails.open).toBe(false);

    expect(
      within(simpleCard).getByRole("switch", { name: ru.simpleAutoWork }),
    ).toBeTruthy();
    expect(
      within(simpleCard).getByLabelText(ru.simpleCheckFrequency),
    ).toBeTruthy();
    expect(simpleCard.textContent).toContain(
      ru.simpleFreqCustom.replace("{minutes}", "45"),
    );

    // Save without opening specialist settings -> preserves all untouched fields
    fireEvent.click(
      within(simpleCard).getByRole("button", { name: ru.save }),
    );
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
    expect(saveCall.input.intervalMinutes).toBe(45);
    expect(saveCall.input.checkouts).toEqual({
      "VKirill/bb-plugin-demo": "/work/demo",
    });
    expect(saveCall.input.prompt).toBe("Custom specialist prompt");
    expect(saveCall.input.prAutomation.dailyModelRunsLimit).toBe(33);
    expect(saveCall.input.prAutomation.protectedPaths).toEqual([
      ".github/workflows/",
      "package.json",
    ]);
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("renders English locale strings on owner home screen and Reject dialog", async () => {
  document.documentElement.lang = "en";
  const app = await loadPluginApp(() => import("../app"));

  // Empty state in EN
  const emptySlot = renderSlot(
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
          remaining: 4500,
        }),
        config: () =>
          configSchema.parse({ projectId: "proj_1", hostId: "host_1" }),
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    expect(await emptySlot.findByText(en.ownerEmptyTitle)).toBeTruthy();
  } finally {
    emptySlot.lifecycle.unmount();
  }

  // Decision card + Reject dialog in EN
  const item = {
    id: "en-card",
    repo: "VKirill/bb-plugin-demo",
    kind: "pr",
    number: 9,
    author: "Karatt",
    title: "Add feature",
    url: "https://github.com/VKirill/bb-plugin-demo/pull/9",
    updated: "2026-12-26T10:00:00Z",
    fingerprint: "fp-en",
    closed: false,
    status: "awaiting_decision",
    ownerSummary: {
      forSha: "sha_en",
      whatChangesRu: "Добавляет функцию.",
      whatChangesEn: "Adds a new feature.",
      whyAskRu: "Нужно решение.",
      whyAskEn: "Needs your product decision.",
      recommendation: "reject",
      recommendationReasonRu: "Не подходит.",
      recommendationReasonEn: "Out of scope.",
      rejectReplyEn: "Thanks! Out of scope for now.",
    },
  };
  const cardSlot = renderSlot(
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
          remaining: 4500,
        }),
        config: () =>
          configSchema.parse({ projectId: "proj_1", hostId: "host_1" }),
        routes: () => ({ sections: [], routes: [] }),
      },
    },
  );
  try {
    const card = await cardSlot.findByTestId("owner-card-en-card");
    expect(
      within(card).getByRole("button", { name: en.ownerAccept }),
    ).toBeTruthy();
    const rejectBtn = within(card).getByRole("button", {
      name: en.ownerReject,
    });
    expect(rejectBtn).toBeTruthy();
    fireEvent.click(rejectBtn);
    expect(
      await cardSlot.findByText(new RegExp(en.rejectDialogTitle)),
    ).toBeTruthy();
  } finally {
    cardSlot.lifecycle.unmount();
  }
});

it("passes visible headSha on Accept and keeps in-progress / freshly released items visible past 24h after ownerActedAt (V1 & V4)", async () => {
  document.documentElement.lang = "ru-RU";
  const app = await loadPluginApp(() => import("../app"));
  const fortyEightHoursAgo = new Date(
    Date.now() - 48 * 60 * 60 * 1000,
  ).toISOString();
  const justNow = new Date().toISOString();
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      rpc: {
        list: () => ({
          items: [
            {
              id: "pr-accept-sha",
              repo: "VKirill/bb-plugin-demo",
              kind: "pr",
              number: 10,
              author: "Karatt",
              title: "Protected change",
              url: "https://github.com/VKirill/bb-plugin-demo/pull/10",
              updated: justNow,
              fingerprint: "fp10",
              status: "awaiting_decision",
              closed: false,
              headSha: "sha_visible_v1",
            },
            {
              id: "pr-releasing-old",
              repo: "VKirill/bb-plugin-releasing",
              kind: "pr",
              number: 11,
              author: "alice",
              title: "Still releasing",
              url: "https://github.com/VKirill/bb-plugin-releasing/pull/11",
              updated: justNow,
              fingerprint: "fp11",
              status: "waiting",
              closed: true,
              mergedAt: justNow,
              mergeCommitSha: "m11",
              ownerActedAt: fortyEightHoursAgo,
            },
            {
              id: "pr-released-now",
              repo: "VKirill/bb-plugin-released",
              kind: "pr",
              number: 12,
              author: "bob",
              title: "Released just now",
              url: "https://github.com/VKirill/bb-plugin-released/pull/12",
              updated: justNow,
              fingerprint: "fp12",
              status: "done",
              closed: true,
              mergedAt: justNow,
              mergeCommitSha: "m12",
              releasedMergeSha: "m12",
              releasedVersion: "1.4.0",
              releasedAt: justNow,
              ownerActedAt: fortyEightHoursAgo,
            },
          ],
          count: 1,
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 4500,
        }),
        config: () =>
          configSchema.parse({ projectId: "proj_1", hostId: "host_1" }),
        routes: () => ({ sections: [], routes: [] }),
        decide: () => ({
          threadId: null,
          status: "analysis",
          action: "review_started",
        }),
      },
    },
  );
  try {
    const recent = await slot.findByTestId("owner-recent-decisions");
    expect(recent.textContent).toContain(ru.ownerStatusReleasing);
    expect(recent.textContent).toContain(
      ru.ownerStatusReleased.replace("{version}", "1.4.0"),
    );

    const card = await slot.findByTestId("owner-card-pr-accept-sha");
    fireEvent.click(within(card).getByRole("button", { name: ru.ownerAccept }));
    await waitFor(() => {
      expect(
        slot.inspection.rpcCalls.some(
          (c: any) =>
            c.method === "decide" &&
            c.input.id === "pr-accept-sha" &&
            c.input.headSha === "sha_visible_v1",
        ),
      ).toBe(true);
    });
  } finally {
    slot.lifecycle.unmount();
    document.documentElement.lang = "en";
  }
});

it("immediately removes card from decisions and shows 'Принято, проверяем код' after Accept even with real turn-start delay", async () => {
  document.documentElement.lang = "ru-RU";
  const { createFakePluginHost } = await import("@get-bb/plugin-sdk/testing");
  const { default: serverPlugin } = await import("../server");
  const app = await loadPluginApp(() => import("../app"));

  const oldOutput =
    "Рекомендую оставить отдельным плагином.\nREPO_PULSE_VERDICT: needs_owner";
  let threadStatus = "idle";
  let sendCalls = 0;
  let turnStartTimer: ReturnType<typeof setTimeout> | undefined;

  const fakeHost = createFakePluginHost({
    pluginId: "repo-pulse",
    settings: { githubToken: "test-only" },
    experimental_callHostRpc: async (call: any) => ({ path: call.input.path }),
    sdk: {
      plugins: {
        list: async () => ({
          plugins: [
            {
              id: "project-folders",
              name: "Projects & Sections",
              enabled: true,
              status: "running",
              version: "1.0.0",
              source:
                "git:https://github.com/VKirill/bb-plugin-project-folders.git@v1.0.0",
            },
          ],
        }),
        callRpc: async ({ method }: any) => {
          if (method === "sections_list") {
            return {
              sections: [
                {
                  id: "sec_pf",
                  projectId: "proj_1",
                  name: "project-folders",
                  hostId: "host_1",
                  path: "/work/bb-plugin-project-folders",
                  kind: "folder",
                  parentId: null,
                },
                {
                  id: "grp_pr",
                  projectId: "proj_1",
                  name: "PR",
                  hostId: "host_1",
                  path: "",
                  kind: "group",
                  parentId: "sec_pf",
                },
              ],
            };
          }
          if (method === "thread_place") return { ok: true };
          return { id: "grp_pr" };
        },
      },
      threads: {
        get: async () => ({
          id: "thr_delay_52",
          status: threadStatus,
          providerId: "pi",
        }),
        output: async () => ({ output: oldOutput }),
        send: async () => {
          sendCalls += 1;
          // Simulate real BB async turn startup delay: thread stays "idle" for 80ms!
          turnStartTimer = setTimeout(() => {
            threadStatus = "active";
          }, 80);
          return {};
        },
        stop: async () => ({}),
      },
    },
  } as any);
  try {
    await fakeHost.bb.storage.kv.set(
      "config",
      configSchema.parse({
        owner: "VKirill",
        projectId: "proj_1",
        hostId: "host_1",
        provider: "pi",
        model: "openai-codex/gpt-6.3-astra",
        permission: "full",
        repositories: ["VKirill/bb-plugin-project-folders"],
        checkouts: {
          "VKirill/bb-plugin-project-folders":
            "/work/bb-plugin-project-folders",
        },
      }),
    );
    await fakeHost.bb.storage.kv.set(
      "item:VKirill/bb-plugin-project-folders:pr:52",
      {
        id: "VKirill/bb-plugin-project-folders:pr:52",
        repo: "VKirill/bb-plugin-project-folders",
        kind: "pr",
        number: 52,
        author: "Karatt",
        title: "Name new chats from their conversation",
        url: "https://github.com/VKirill/bb-plugin-project-folders/pull/52",
        updated: new Date().toISOString(),
        fingerprint: "fp_delay_52",
        status: "awaiting_decision",
        closed: false,
        headSha: "3d26306c4619fc5663b0340fb6b8681ff0b4e905",
        lastReviewedSha: "3d26306c4619fc5663b0340fb6b8681ff0b4e905",
        reviewVerdict: "needs_owner",
        reviewRounds: 1,
        prChecksState: "passing",
        threadId: "thr_delay_52",
        prGroupId: "grp_pr",
        ownerSummary: {
          forSha: "3d26306c4619fc5663b0340fb6b8681ff0b4e905",
          whatChangesRu: "Добавляет автоматическое переименование новых чатов.",
          whyAskRu: "Встроить функцию в плагин или оставить отдельно?",
          recommendation: "accept",
          recommendationReasonRu: "Полезная функция, выключена по умолчанию.",
          rejectReplyEn: "Thanks @Karatt!",
        },
      },
    );
    await serverPlugin(fakeHost.bb);

    const slot = renderSlot(
      app.navPanels[0],
      { subPath: "" },
      {
        rpc: {
          list: () => fakeHost.harness.behavior.callRpc("list", null),
          config: () => fakeHost.harness.behavior.callRpc("config", null),
          routes: () => fakeHost.harness.behavior.callRpc("routes", null),
          decide: (input: any) =>
            fakeHost.harness.behavior.callRpc("decide", input),
        },
      },
    );
    try {
      const card = await slot.findByTestId(
        "owner-card-VKirill/bb-plugin-project-folders:pr:52",
      );
      fireEvent.click(
        within(card).getByRole("button", { name: ru.ownerAccept }),
      );

      // Immediately after Accept (while threadStatus is STILL "idle" during the 80ms delay):
      // card leaves owner decisions and shows "Принято, проверяем код"
      await waitFor(() => {
        expect(sendCalls).toBe(1);
        expect(
          slot.queryByTestId(
            "owner-card-VKirill/bb-plugin-project-folders:pr:52",
          ),
        ).toBeNull();
        expect(
          slot.getByTestId("owner-recent-decisions").textContent,
        ).toContain(ru.ownerStatusAcceptedChecking);
      });
      expect(threadStatus).toBe("idle");
    } finally {
      slot.lifecycle.unmount();
    }
  } finally {
    if (turnStartTimer) clearTimeout(turnStartTimer);
    document.documentElement.lang = "en";
    await fakeHost.harness.lifecycle.dispose();
  }
});
