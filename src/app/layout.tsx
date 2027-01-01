import type { Metadata, Viewport } from "next";
import "./fonts.css";
import "./globals.css";
import { UserProvider } from "@/context/UserContext";
import { KeyboardShortcutsProvider } from "@/context/KeyboardShortcutsContext";
import { ToastProvider } from "@/components/ui/Toast";
import { getCurrentUser } from "@/lib/auth/session";
import { APPEARANCE_SCRIPT } from "@/lib/appearance";

// What nearly every page uses, fetched before the styles ask for it. fonts.css
// has the rest. latin-ext covers Turkish and other European text.
const PRELOADED_FONTS = ["latin", "latin-ext"].flatMap((alphabet) => [
  `plex-sans-${alphabet}`,
  `plex-sans-${alphabet}-italic`,
  ...[400, 500, 600].map((weight) => `plex-mono-${alphabet}-${weight}`),
]);

export const metadata: Metadata = {
  title: "Tamam",
  description: "High-performance agile project management and issue tracking platform",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // No maximumScale: capping it stops people zooming in (WCAG 1.4.4).
  viewportFit: "cover",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Only the signed-in user is sent to the browser. The full user directory is
  // fetched per page, scoped to what the caller is allowed to see.
  const sessionUser = await getCurrentUser();

  return (
    // The theme script sets data-theme and data-density before the first paint;
    // the server can't know them, so React is told not to compare them.
    <html lang="en" data-density="compact" suppressHydrationWarning>
      <head>
        {PRELOADED_FONTS.map((name) => (
          <link key={name} rel="preload" href={`/fonts/${name}.woff2`} as="font" type="font/woff2" crossOrigin="" />
        ))}
        <script dangerouslySetInnerHTML={{ __html: APPEARANCE_SCRIPT }} />
      </head>
      <body className="font-sans antialiased text-ink bg-page">
        <UserProvider sessionUser={sessionUser}>
          <ToastProvider>
            <KeyboardShortcutsProvider>{children}</KeyboardShortcutsProvider>
          </ToastProvider>
        </UserProvider>
      </body>
    </html>
  );
}
