export const DSH_PLUGIN_PACKAGE = "dsh-pi-employee";

export { apply, DSH_PLUGIN_INJECT, DSH_PLUGIN_NAME, inject, name } from "./plugin.js";
export {
  DSH_PI_REPORT_SOURCE_KIND,
  buildDshReportMessage,
  createDshReportDelivery,
} from "./dsh-host-adapter/index.js";
export type {
  DshInboxMessageLike,
  DshInboxSnapshot,
  DshReportAgent,
  DshReportContentBlock,
  DshReportDelivery,
  DshReportDeliveryPorts,
  DshReportDiagnosticEvent,
  DshReportMessage,
  DshReportOutboundFrame,
  DshSessionEventLike,
  DshSessionLogSnapshotLike,
} from "./dsh-host-adapter/index.js";
export { HubLink, HubLinkError, resolvePluginHubHome } from "./hub-link.js";
export type {
  DelegateOutcome,
  DelegateRequestInput,
  HubLinkNotificationFrame,
  HubLinkOptions,
} from "./hub-link.js";
