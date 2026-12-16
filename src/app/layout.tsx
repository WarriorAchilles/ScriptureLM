import type { Metadata } from "next";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import { AppThemeProvider } from "@/components/app-theme-provider";
import { SessionProvider } from "@/components/session-provider";
import "./globals.css";

export const metadata: Metadata = {
  title: "ScriptureLM",
  description: "Theological research workspace — shared catalog, RAG chat, grounded summaries.",
  icons: {
    icon: [
      {
        url: "/scripturelm-logo-fire-subtle.png",
        type: "image/png",
      },
    ],
    apple: "/scripturelm-logo-fire-subtle.png",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <AppThemeProvider>
          <SessionProvider>{children}</SessionProvider>
        </AppThemeProvider>
      </body>
    </html>
  );
}
