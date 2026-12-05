import type { Metadata } from "next";
import { IntentLink } from "@/components/IntentLink";
import { BackgroundControl } from "@/components/BackgroundControl";
import { LiquidBackground } from "@/components/LiquidBackground";
import { PageTools } from "@/components/PageTools";
import { AuthorControl } from "@/components/AuthorControl";
import { NavBar } from "@/components/NavBar";
import { SiteHeader } from "@/components/SiteHeader";
import { PageTransition } from "@/components/PageTransition";
import { getSiteSettings, siteBackgroundImages } from "@/lib/directus";
import { siteConfig } from "@/lib/site-config";
import {
  THEME_BOOTSTRAP_SCRIPT,
  resolveThemeColor,
  rgbChannels,
} from "@/lib/theme-color";
import { LIQUID_BOOTSTRAP_SCRIPT } from "@/lib/liquid-preferences";
import "./globals.css";

export const metadata: Metadata = {
  title: siteConfig.title,
  description: siteConfig.description,
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000"),
  icons: {
    icon: "/icon.png",
    shortcut: "/favicon.ico",
    apple: "/apple-icon.png",
  },
  openGraph: {
    title: siteConfig.title,
    description: siteConfig.description,
    type: "website",
  },
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const settings = await getSiteSettings();
  const eagerPrefetch = process.env.RESOURCE_PROFILE !== "low-2gb";
  const bgImages = siteBackgroundImages(settings);
  const bgUrl = bgImages[0]?.url ?? null;
  const blur = settings?.background_blur ?? 8;
  const siteTheme = resolveThemeColor(settings?.accent_color);

  return (
    <html
      lang="zh-CN"
      data-scroll-behavior="smooth"
      suppressHydrationWarning
      style={
        {
          "--site-accent-base": siteTheme.base,
          "--site-accent-readable": siteTheme.readable,
          "--site-on-accent": siteTheme.onAccent,
          "--site-accent-rgb": rgbChannels(siteTheme.rgb),
        } as React.CSSProperties
      }
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: LIQUID_BOOTSTRAP_SCRIPT }} />
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_SCRIPT }} />
      </head>
      <body>
        {bgUrl ? (
          <div
            className="site-bg"
            style={{
              backgroundImage: `url(${bgUrl})`,
              "--site-bg-blur": `${blur}px`,
            } as React.CSSProperties}
            aria-hidden="true"
          />
        ) : null}
        <LiquidBackground />

        <a href="#main-content" className="skip-link">
          跳到主要内容
        </a>

        <SiteHeader>
          <IntentLink className="brand" href="/" eager={eagerPrefetch} aria-label={`${siteConfig.title} - 首页`}>
            {siteConfig.title}
          </IntentLink>
          <NavBar eagerPrefetch={eagerPrefetch} />
          <div className="site-header-actions">
            <AuthorControl />
            <BackgroundControl
              images={bgImages}
              defaultBlur={blur}
              siteAccentColor={siteTheme.base}
            />
          </div>
        </SiteHeader>

        <div id="main-content" tabIndex={-1}>
          <PageTransition>{children}</PageTransition>
        </div>

        <PageTools />
      </body>
    </html>
  );
}
