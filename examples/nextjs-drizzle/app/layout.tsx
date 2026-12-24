import type { ReactNode } from "react";
import "./globals.css";

export const metadata = {
  title: "Notes · RattleDB + Drizzle + Next.js",
  description: "A simple Apple Notes–style notes app backed by RattleDB through Drizzle ORM.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
