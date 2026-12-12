import type { Metadata } from "next";
import "./globals.css";
import "./dashboard.css";
import "./explorer.css";
import "./operations.css";

export const metadata: Metadata = {
  title: "GhostRoute Console",
  description: "Read-only GhostRoute observability console",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
