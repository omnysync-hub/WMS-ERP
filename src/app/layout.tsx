import type { Metadata } from "next";
import { Inter } from "next/font/google";
import "./globals.css";
import AppShell from "@/components/layout/AppShell";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter" });

export const metadata: Metadata = {
  title: "Workman Services ERP — Operations & Management",
  description: "Workman Services Operations, Dispatch, Mobile Execution & Accounts",
  icons: {
    icon: "/logo.png",
    shortcut: "/logo.png",
    apple: "/logo.png",
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en-GB" className={inter.variable}>
      <body className="font-sans antialiased text-charcoal bg-background">
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
