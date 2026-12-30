// The package.json build config plus Azure Artifact Signing. Only the release
// workflow uses it, so local and unsigned builds need no Azure credentials.
import { readFileSync } from "fs";

const { build } = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8"));

export default {
  ...build,
  forceCodeSigning: true,
  win: {
    ...build.win,
    // These already carry ImageMagick Studio's signature; leave it in place.
    signExts: ["!ImageMagick-installer.exe", "!-Q16-HDRI-x64-dll.exe"],
    azureSignOptions: {
      publisherName: "My Forever Books LLC",
      endpoint: "https://eus.codesigning.azure.net/",
      codeSigningAccountName: "myforeverbooks",
      certificateProfileName: "imessage-exporter",
    },
  },
};
