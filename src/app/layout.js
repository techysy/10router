import { Inter } from "next/font/google";
import { GoogleAnalytics } from "@next/third-parties/google";
import "material-symbols/outlined.css";
import "./globals.css";
import { ThemeProvider } from "@/shared/components/ThemeProvider";
import "@/lib/network/initOutboundProxy"; // Auto-initialize outbound proxy env
import "@/shared/services/bootstrap"; // Auto-run initializeApp (watchdog, auto-resume tunnel)
import { initConsoleLogCapture } from "@/lib/consoleLogBuffer";
import { RuntimeI18nProvider } from "@/i18n/RuntimeI18nProvider";
import ChunkReloadGuard from "@/shared/components/ChunkReloadGuard";

// Hook console immediately at module load time (server-side only, runs once)
initConsoleLogCapture();

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
});

export const metadata = {
  title: "10Router - AI Infrastructure Management",
  description: "One endpoint for all your AI providers. Manage keys, monitor usage, and scale effortlessly.",
  icons: {
    icon: "/favicon.svg",
  },
};

export const viewport = {
  themeColor: "#0a0a0a",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Pre-paint theme bootstrap (next-themes pattern): resolves the stored
            preference — "system" follows prefers-color-scheme, so Windows
            personalization / macOS appearance / the fnOS browser drive the UI
            with no manual toggle — and sets the class + theme-color BEFORE the
            first paint. Without this every page (login included) rendered in
            whatever the last hard-toggled state was, and dark-on-daylight was
            stuck until a toggle existed. Storage shape = zustand persist
            ({"state":{theme,systemFamily}}); falls back to raw values and
            "system". */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var raw=null;try{raw=localStorage.getItem('theme')}catch(e){}
var t=null,f='classic';if(raw){try{var j=JSON.parse(raw);t=(j&&j.state&&j.state.theme)||null;f=(j&&j.state&&j.state.systemFamily)||'classic'}catch(e){t=raw}}
var KNOWN=['system','light','dark','brutal','gruvbox','nord','dracula','glass-light','glass-dark'];
if(KNOWN.indexOf(t)<0)t='system';
var sysDark=!!(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches);
var P=f==='glass'?{l:'glass-light',d:'glass-dark'}:{l:'light',d:'dark'};
var DARKF=['dark','gruvbox','nord','dracula','glass-dark'];
var e=t==='system'?(sysDark?P.d:P.l):t;
var isDark=DARKF.indexOf(e)>=0;
var r=document.documentElement;
var CLS=['dark','brutal','theme-gruvbox','theme-nord','theme-dracula','theme-glass-light','theme-glass-dark'];
for(var i=0;i<CLS.length;i++)r.classList.remove(CLS[i]);
if(isDark)r.classList.add('dark');
if(e==='brutal')r.classList.add('brutal');else if(e!=='light'&&e!=='dark')r.classList.add('theme-'+e);
r.style.colorScheme=isDark?'dark':'light';
var TC={brutal:'#FFF6E5',gruvbox:'#282828',nord:'#2e3440',dracula:'#282a36','glass-light':'#eef2f8','glass-dark':'#141822'};
var m=document.querySelector('meta[name="theme-color"]');
if(m)m.setAttribute('content',TC[e]||(isDark?'#0a0a0a':'#FDFAF6'));
}catch(e){}})();`,
          }}
        />
        <script
          dangerouslySetInnerHTML={{
            __html: `if(document.fonts&&document.fonts.ready){document.fonts.ready.then(function(){document.documentElement.classList.add('fonts-loaded')})}else{document.documentElement.classList.add('fonts-loaded')}`,
          }}
        />
        {/* Pre-paint capsule-style switch (same pattern as the theme bootstrap
            above): the user can turn the floating-capsule layout off from the
            Experimental page, and that choice is a per-browser display
            preference, so it lives in localStorage. Reading it before the
            first paint avoids a flash of the wrong layout. Storage shape =
            zustand persist ({"state":{"capsule":true}}); a missing/garbled
            value falls back to "capsule on". */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var raw=null;try{raw=localStorage.getItem('capsuleUi')}catch(e){}
var on=true;if(raw){try{var j=JSON.parse(raw);if(j&&j.state&&typeof j.state.capsule==='boolean')on=j.state.capsule}catch(e){on=true}}
if(!on)document.documentElement.classList.add('capsule-off');
}catch(e){}})();`,
          }}
        />
      </head>
      <body className={`${inter.variable} font-sans antialiased`}>
        <ThemeProvider>
          <RuntimeI18nProvider>
            {children}
          </RuntimeI18nProvider>
        </ThemeProvider>
        {/* Recovers a blank page after an upgrade (stale chunk map) with one reload. */}
        <ChunkReloadGuard />
        <GoogleAnalytics gaId={"G-LC959F603F"} />
      </body>
    </html>
  );
}
