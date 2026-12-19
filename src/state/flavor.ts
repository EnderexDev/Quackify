// Quackify Dev (npm run app:dev, identifier dev.enderex.quackify.dev) puts "dev" on <html>, and
// its icon (code badge), favicon and the "DEV" tag in the title bar tell it apart; the palette is the same.
import { getIdentifier } from "@tauri-apps/api/app";

getIdentifier()
  .then((id) => {
    const dev = id.endsWith(".dev");
    document.documentElement.classList.toggle("dev", dev);
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (link && dev) link.href = "/favicon-dev.png";
  })
  .catch(() => {});
