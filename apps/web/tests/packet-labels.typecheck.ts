// Compiled by the web TypeScript check; this fixture is not executed at runtime.
import {
  buildPrintablePacketHtml,
  type PacketLabels,
} from '../../../packages/packet/pdf_export.mjs';

export function checkPacketLabelCompatibility(
  labels: PacketLabels,
  partialLabels: Partial<PacketLabels>,
  translations: Readonly<Record<string, string | undefined>>,
): void {
  // Existing callers may pass a typed interface without a string index signature.
  buildPrintablePacketHtml({}, {}, { labels });
  buildPrintablePacketHtml({}, {}, { labels: partialLabels });
  buildPrintablePacketHtml({}, {}, { labels: translations });
  buildPrintablePacketHtml({}, {}, {
    labels: { ...labels, 'v.enrolment_certificate': 'Certificate of enrolment' },
  });
  // @ts-expect-error Labels must be strings (or undefined).
  buildPrintablePacketHtml({}, {}, { labels: { checklist: 42 } });
  // @ts-expect-error Custom verification labels must also be strings.
  buildPrintablePacketHtml({}, {}, { labels: { 'v.enrolment_certificate': 42 } });
}
