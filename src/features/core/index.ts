/** Публичный API «Ядра» для других разделов (настройки, админка). */
export { coreApi, CoreError } from './api';
export type { CoreAccount, CoreAccounts, CoreIntegration, CoreMcpServer, CoreMemory, CoreNode, CoreNote, CoreSkill, CoreUsageRow, ProviderId } from './api';
export { formatTokens, Chain, MarkdownText, EFFORT_LABEL, workParts } from './parts';
export { modelLabel } from './modelLabel';
export { effortOptions, effortTitle } from './effort';
export { EffortIcon } from './composerIcons';
export { BrandMark } from './brands';
export { toggleCorePanel, openCorePanel } from './panel';
