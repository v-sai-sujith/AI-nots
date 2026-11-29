import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "TabNote AI — Live Screen & Audio Note Generator",
  description:
    "Capture meetings, lectures, chat threads, or documents and synthesize structured, noise-free notes using Groq Cloud AI.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-white text-slate-900 antialiased">
        {children}
      </body>
    </html>
  );
}
