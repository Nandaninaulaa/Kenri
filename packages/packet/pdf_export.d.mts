export interface PacketLabels {
  documentTitle: string;
  scheme: string;
  version: string;
  outcome: string;
  asOf: string;
  digest: string;
  officialSource: string;
  apply: string;
  checklist: string;
  noDocuments: string;
  source: string;
  clause: string;
  sourceLink: string;
  documentToVerify?: string;
  note: string;
}
/** Heading overrides or a dictionary including verification text_key translations. */
export type PacketLabelOverrides = Partial<PacketLabels> | Readonly<Record<string, string | undefined>>;
export interface PacketDecision {
  scheme_id?: string;
  version?: string;
  outcome?: string;
  as_of?: string;
  decision_digest?: string;
  verify?: ReadonlyArray<{
    id: string;
    label?: string;
    text_key?: string;
    source_id?: string;
    clause?: string;
    source_url?: string;
  }>;
}
export interface PacketScheme {
  names?: Record<string, string>;
  title?: string;
  name?: string;
  authority?: string;
  benefit_summary?: string;
  description?: string;
  official_url?: string;
  application_url?: string;
}
export declare function escapeHtml(value: unknown): string;
export declare function safeHttpUrl(value: unknown): string | null;
export declare function buildPrintablePacketHtml(
  decision: PacketDecision,
  scheme?: PacketScheme,
  options?: { lang?: string; dir?: "ltr" | "rtl"; labels?: PacketLabelOverrides },
): string;
