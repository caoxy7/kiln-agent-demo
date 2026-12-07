import type { Metadata } from "next";
import { Workspace } from "./workspace";
import "./globals.css";

export const metadata: Metadata = {
  title: "Kiln · 通用 Agent",
  description: "交办任务，查看 Agent 的操作，打开文件和可交互网页成果。",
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
      <body className="antialiased"><Workspace />{children}</body>
    </html>
  );
}
