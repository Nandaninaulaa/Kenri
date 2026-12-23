import type { Metadata } from "next";
import { workspaceKey } from "../lib/cloud-programs";
import {
  DEFAULT_LOCALE,
  getLocaleDirection,
} from "../lib/i18n";
import { LocaleProvider } from "./locale-provider";
import { SiteFooter, SiteHeader } from "./site-chrome";
import { ServiceWorkerRegistrar } from "./sw-register";
import "./globals.css";

export const metadata: Metadata = {
  title: "Kenri | Find public benefits and support",
  description:
    "Find public benefits by country and need, check eligibility privately, and follow official guidance.",
};

const localeBootstrapScript =
  '(() => { try { var k = "kenri:locale"; var d = {"en":"ltr","hi":"ltr","bn":"ltr","ta":"ltr","es":"ltr"}; var v = (localStorage.getItem(k) || "").trim().toLowerCase(); if (Object.prototype.hasOwnProperty.call(d, v)) { document.documentElement.lang = v; document.documentElement.dir = d[v]; } } catch (_) {} })();';

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const defaultDir = getLocaleDirection(DEFAULT_LOCALE);
  const showWorkspace = Boolean(workspaceKey);

  return (
    <html lang={DEFAULT_LOCALE} dir={defaultDir} suppressHydrationWarning>
      <head>
        <meta
          httpEquiv="Content-Security-Policy"
          content={`default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""}; style-src 'self' 'unsafe-inline'; connect-src 'self' https://generativelanguage.googleapis.com https://api.openai.com https://api.anthropic.com; img-src 'self' data:; base-uri 'none'; form-action 'none';`}
        />
        <link rel="manifest" href="/manifest.webmanifest" />
        <script dangerouslySetInnerHTML={{ __html: localeBootstrapScript }} />
        <script src="/kenri-wasm-runtime.js" />
      </head>
      <body>
        <LocaleProvider>
          <SiteHeader showWorkspace={showWorkspace} />
          {children}
          <ServiceWorkerRegistrar />
          <SiteFooter showWorkspace={showWorkspace} />
        </LocaleProvider>
      </body>
    </html>
  );
}
