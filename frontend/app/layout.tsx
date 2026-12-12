import './globals.css';
import type { ReactNode } from 'react';
export const metadata = { title: 'AI Software Factory', description: 'Multi-agent software factory with a persistent repository context engine' };
export default function RootLayout({ children }: { children: ReactNode }) {
  return (<html lang="en"><body>{children}</body></html>);
}
