import type { Metadata } from "next";
import { LiveUpdateProvider } from "../components/live-update";
import { getReleaseInfo } from "../lib/release.mjs";
import "./globals.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "仓序 · 服装仓库",
  description: "独立的服装仓库管理工作台，管理商品、库位、出入库、调拨、盘点与库存流水。",
  icons: {
    icon: "/favicon.svg",
    shortcut: "/favicon.svg",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body className="antialiased"><LiveUpdateProvider initialVersion={getReleaseInfo()}>{children}</LiveUpdateProvider></body>
    </html>
  );
}
