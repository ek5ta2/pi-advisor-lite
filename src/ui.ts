import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AdvisorCore } from "./core.ts";

export const ADVISOR_COMMAND = "advisor-model";
const STATUS_KEY = `command:/${ADVISOR_COMMAND}`;
const OFF_LABEL = "不启用顾问";

function updateStatus(ctx: ExtensionContext, core: AdvisorCore): void {
  try {
    ctx.ui.setStatus(STATUS_KEY, core.status(ctx));
  } catch {
  }
}

export function registerAdvisorUi(pi: ExtensionAPI, core: AdvisorCore): void {
  pi.registerCommand(ADVISOR_COMMAND, {
    description: "Choose the advisor model for this session",
    handler: async (args, ctx) => {
      const requested = args.trim();
      if (requested === "off" || requested === "disable") {
        core.setSelectedRef(pi, ctx, null);
        try {
          ctx.ui.setStatus(STATUS_KEY, core.statusForRef(ctx, null));
        } catch {
        }
        if (ctx.hasUI) ctx.ui.notify("顾问已关闭", "info");
        return;
      }

      const choices = core.choices(ctx);
      if (choices.length === 0) {
        if (ctx.hasUI) ctx.ui.notify("没有可用的模型", "warning");
        return;
      }

      let selectedRef: string | null | undefined;
      if (requested) {
        const match = choices.find((choice) => choice.ref === requested);
        if (!match) {
          if (ctx.hasUI) ctx.ui.notify(`未找到模型：${requested}`, "error");
          return;
        }
        selectedRef = match.ref;
      } else {
        if (!ctx.hasUI) return;
        let visible = choices;
        if (choices.length > 12) {
          const query = await ctx.ui.input(
            "筛选顾问模型",
            "输入模型名或 provider；留空显示全部",
          );
          if (query === undefined) return;
          const needle = query.trim().toLowerCase();
          if (needle) {
            visible = choices.filter((choice) => (
              choice.ref.toLowerCase().includes(needle)
              || choice.label.toLowerCase().includes(needle)
            ));
          }
          if (visible.length === 0) {
            ctx.ui.notify("没有匹配的模型", "warning");
            return;
          }
          if (visible.length === 1) selectedRef = visible[0].ref;
        }
        if (selectedRef === undefined) {
          const current = core.selectedRef(ctx);
          const labels = [
            current === null ? `✓ ${OFF_LABEL}` : OFF_LABEL,
            ...visible.map((choice) => `${choice.ref === current ? "✓ " : ""}${choice.label}`),
          ];
          const picked = await ctx.ui.select("选择顾问模型", labels);
          if (picked === undefined) return;
          if (picked === OFF_LABEL || picked === `✓ ${OFF_LABEL}`) selectedRef = null;
          else selectedRef = visible[labels.indexOf(picked) - 1]?.ref;
        }
      }

      if (selectedRef === undefined) return;
      core.setSelectedRef(pi, ctx, selectedRef);
      try {
        ctx.ui.setStatus(STATUS_KEY, core.statusForRef(ctx, selectedRef));
      } catch {
      }
      if (ctx.hasUI) {
        ctx.ui.notify(
          selectedRef ? `顾问已设置为 ${core.labelForRef(ctx, selectedRef)}` : "顾问已关闭",
          "info",
        );
      }
    },
  });

  pi.on("session_start", (_event, ctx) => updateStatus(ctx, core));
  pi.on("session_tree", (_event, ctx) => updateStatus(ctx, core));
  // pi-web may attach the UI stream after session_start, so refresh once a run is live.
  pi.on("before_agent_start", (_event, ctx) => updateStatus(ctx, core));
  pi.on("agent_end", (_event, ctx) => updateStatus(ctx, core));
}
