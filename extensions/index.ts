import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAdvisorCore } from "../src/core.ts";
import { registerAdvisorUi } from "../src/ui.ts";

export default function advisorExtension(pi: ExtensionAPI): void {
  const core = createAdvisorCore(pi);
  registerAdvisorUi(pi, core);
}
