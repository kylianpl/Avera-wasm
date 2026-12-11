// Pure detection/diagnosis logic for app/troubleshoot.html.
// Kept dependency-free so it can be unit-tested in Node.

export const BROWSERS = [
  ["auto", "Auto-detect"],
  ["firefox", "Firefox (release)"],
  ["esr", "Firefox ESR"],
  ["librewolf", "LibreWolf"],
  ["floorp", "Floorp"],
  ["waterfox", "Waterfox"],
  ["zen", "Zen Browser"],
  ["chromium", "Chromium"],
  ["chrome", "Google Chrome"],
  ["edge", "Microsoft Edge"],
  ["opera", "Opera"],
  ["vivaldi", "Vivaldi"],
  ["brave", "Brave"],
  ["safari", "Safari"],
  ["epiphany", "Epiphany (WebKitGTK)"],
  ["webkitgtk", "WebKitGTK / MiniBrowser"],
  ["angelfish", "Angelfish (QtWebEngine)"],
  ["ladybird", "Ladybird"],
  ["other", "Other / unknown"],
];

export const DISTROS = [
  ["auto", "Auto-detect"],
  ["arch", "Arch Linux"],
  ["debian", "Debian"],
  ["ubuntu", "Ubuntu"],
  ["fedora", "Fedora"],
  ["opensuse", "openSUSE"],
  ["linux-other", "Other Linux"],
  ["windows", "Windows"],
  ["macos", "macOS"],
  ["android", "Android"],
  ["ios", "iOS / iPadOS"],
  ["other", "Other / unknown"],
];

const num = (v) => String(v ?? "").split(/[^\d]+/).filter(Boolean).slice(0, 3).map(Number);
export function compareVersions(a, b) {
  const x = num(a), y = num(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  return 0;
}

export function detectOs(ua = "", platform = "") {
  const s = `${ua} ${platform}`;
  if (/Android/i.test(s)) return "android";
  if (/iPhone|iPad|iPod/i.test(s)) return "ios";
  if (/Windows/i.test(s)) return "windows";
  if (/Mac OS X|Macintosh/i.test(s)) return "macos";
  if (/Linux|X11/i.test(s)) return "linux";
  return "unknown";
}

export function detectBrowser(ua = "") {
  const m = (re) => (ua.match(re) || [])[1] || "";
  if (/Ladybird\//i.test(ua)) {
    return { browser: "ladybird", engine: "ladybird", version: m(/Ladybird\/([\d.]+)/i) };
  }
  if (/OPR\//i.test(ua)) {
    return { browser: "opera", engine: "chromium", version: m(/OPR\/([\d.]+)/i) };
  }
  if (/Vivaldi\//i.test(ua)) {
    return { browser: "vivaldi", engine: "chromium", version: m(/Vivaldi\/([\d.]+)/i) };
  }
  if (/Edg\//i.test(ua)) {
    return { browser: "edge", engine: "chromium", version: m(/Edg\/([\d.]+)/i) };
  }
  if (/QtWebEngine\//i.test(ua)) {
    return { browser: "angelfish", engine: "chromium", version: m(/QtWebEngine\/([\d.]+)/i) };
  }
  if (/Firefox\//i.test(ua)) {
    const rv = m(/rv:([\d.]+)/i);
    return { browser: "firefox", engine: "gecko", version: m(/Firefox\/([\d.]+)/i), gecko: rv };
  }
  if (/Chromium\//i.test(ua)) {
    return { browser: "chromium", engine: "chromium", version: m(/Chromium\/([\d.]+)/i) };
  }
  if (/Chrome\//i.test(ua)) {
    return { browser: "chrome", engine: "chromium", version: m(/Chrome\/([\d.]+)/i) };
  }
  if (/Epiphany\//i.test(ua)) {
    return { browser: "epiphany", engine: "webkit", version: m(/Epiphany\/([\d.]+)/i) };
  }
  if (/Version\/[\d.]+.*Safari\//i.test(ua)) {
    return { browser: "safari", engine: "webkit", version: m(/Version\/([\d.]+)/i) };
  }
  if (/AppleWebKit\//i.test(ua)) {
    return { browser: "webkitgtk", engine: "webkit", version: "" };
  }
  return { browser: "other", engine: "unknown", version: "" };
}

export function normalizeFeatures(raw = {}) {
  const ok = (v) => v === true || v === "function" || v === "yes";
  const codec = (v) => v === true || v === "yes";
  return {
    videoDecoder: ok(raw.videoDecoder),
    audioDecoder: ok(raw.audioDecoder),
    videoFrame: ok(raw.videoFrame),
    h264: codec(raw.h264),
    hevc: codec(raw.hevc),
    av1: codec(raw.av1),
    sab: ok(raw.sab ?? raw.sharedArrayBuffer),
    coi: ok(raw.coi ?? raw.crossOriginIsolated),
    webgl2: ok(raw.webgl2),
  };
}

const pref = (value) => ({ kind: "prefs", value });

function fedoraCodecStep(browser) {
  const isChromium = ["chromium", "chrome", "brave"].includes(browser);
  if (isChromium) {
    return {
      title: "Fedora: Chromium codecs",
      text: "Fedora 45 Chromium 158 reports H.264/AAC through WebCodecs and plays H.264 out of the box (system libopenh264). If H.264 is missing, update Chromium first; chromium-freeworld was retired in 2023. Google Chrome or Flathub Chromium are fallbacks. HEVC is not exposed by Chromium on Linux.",
      command: [
        "sudo dnf upgrade chromium",
        "# If H.264 is still missing, try Google Chrome or Flathub Chromium:",
        "flatpak install flathub org.chromium.Chromium",
        "flatpak install flathub org.chromium.Chromium.Codecs",
      ].join("\n"),
    };
  }
  const cmds = [
    "sudo dnf install https://mirrors.rpmfusion.org/free/fedora/rpmfusion-free-release-$(rpm -E %fedora).noarch.rpm",
    "sudo dnf install https://mirrors.rpmfusion.org/nonfree/fedora/rpmfusion-nonfree-release-$(rpm -E %fedora).noarch.rpm",
    "sudo dnf swap ffmpeg-free ffmpeg --allowerasing",
    "sudo dnf install openh264 mozilla-openh264",
  ];
  if (["epiphany", "webkitgtk"].includes(browser)) {
    cmds.push("sudo dnf install gstreamer1-plugins-bad-freeworld gstreamer1-plugins-ugly gstreamer1-plugin-libav gstreamer1-plugin-openh264 gstreamer1-vaapi");
  }
  if (browser === "firefox" || browser === "esr") {
    cmds.push("# Then restart Firefox and check about:support → Codec Support");
  }
  return {
    title: "Fedora: full codec stack (RPM Fusion)",
    text: "Fedora 45 Firefox 162 already decodes H.264 out of the box via libopenh264. RPM Fusion's full ffmpeg adds native H.264/HEVC decoders (and GStreamer adds them for WebKitGTK), but it does NOT enable HEVC WebCodecs in Firefox/Chromium: that is gated by the browser/platform. Use the HEVC pref with a platform decoder for Firefox, or WebKitGTK with gst-libav. Silverblue/Kinoite: rpm-ostree install + reboot, or libavcodec-freeworld.",
    command: cmds.join("\n"),
  };
}

function distroCodecStep(distro, browser) {
  if (distro === "fedora") return fedoraCodecStep(browser);
  if (distro === "arch") {
    return {
      title: "Arch: install codecs",
      text: "Install the codec packages for the engine you use.",
      command: [
        "sudo pacman -Syu firefox chromium",
        "sudo pacman -S gst-libav gst-plugins-good gst-plugins-bad gst-plugins-ugly",
        "# Opera/Vivaldi: install their ffmpeg codecs package (extra/AUR)",
      ].join("\n"),
    };
  }
  if (distro === "debian" || distro === "ubuntu") {
    const chromium = ["chromium", "chrome", "brave"].includes(browser);
    const webkit = ["epiphany", "webkitgtk"].includes(browser);
    return {
      title: "Debian/Ubuntu: update the browser and codecs",
      text: chromium
        ? "Debian Chromium is built with proprietary codecs; Ubuntu's Chromium is a snap with codecs. If H.264 is missing, update the package or use Google Chrome/Flathub Chromium."
        : webkit
          ? "Install the GStreamer codec stack for WebKitGTK."
          : "Debian's main ffmpeg keeps native H.264/HEVC decoders and the current firefox-esr includes WebCodecs. On an old release, update or use the Mozilla build/Flatpak.",
      command: (chromium
        ? ["sudo apt update", "sudo apt install chromium"]
        : webkit
          ? ["sudo apt update", "sudo apt install gstreamer1.0-libav gstreamer1.0-plugins-good gstreamer1.0-plugins-bad"]
          : ["sudo apt update", "sudo apt install firefox-esr"]).join("\n"),
    };
  }
  if (distro === "opensuse") {
    return {
      title: "openSUSE: enable Packman codecs",
      text: "Packman provides the full ffmpeg/GStreamer codecs.",
      command: [
        "sudo zypper addrepo -cfp 90 https://ftp.gwdg.de/pub/linux/misc/packman/suse/openSUSE_Tumbleweed/ packman",
        "sudo zypper dup --from packman --allow-vendor-change",
        "sudo zypper install ffmpeg-4 gstreamer-plugins-bad gstreamer-plugins-libav",
      ].join("\n"),
    };
  }
  if (distro === "windows") {
    const edge = browser === "edge";
    const chromium = ["chromium", "chrome", "opera", "vivaldi", "brave"].includes(browser);
    const firefox = ["firefox", "esr", "librewolf", "floorp", "waterfox", "zen"].includes(browser);
    if (chromium) {
      return {
        title: "Windows: Chrome/Chromium uses hardware HEVC only",
        text: "Chrome/Chromium/Opera/Vivaldi/Brave decode HEVC through D3D11VA and do NOT need the Microsoft Store extension, but they have no software HEVC fallback. The GPU/driver must expose HEVC; VMs/RDP sessions often do not. Check chrome://gpu → Video Decode / HEVC and keep the GPU driver updated.",
        command: "chrome://gpu",
      };
    }
    if (edge || firefox) {
      return {
        title: "Windows: HEVC via Media Foundation",
        text: edge
          ? "Edge decodes HEVC through Media Foundation (MFT) and needs the HEVC Video Extensions from the Microsoft Store, plus a GPU/driver with HEVC support."
          : "Firefox native HEVC uses Media Foundation (MFT) since Firefox 133 and needs the HEVC Video Extensions; WebCodecs HEVC also needs dom.media.webcodecs.h265.enabled=true (Microsoft Windows enablement is still tracked upstream).",
        command: [
          "winget install --id 9NMZLZ57R3T7 --source msstore",
          "# or open: ms-windows-store://pdp/?ProductId=9NMZLZ57R3T7",
          "# then check about:support / chrome://gpu for HEVC hardware decoding",
        ].join("\n"),
      };
    }
    return {
      title: "Windows: HEVC support",
      text: "Install the HEVC Video Extensions and use a GPU/driver with HEVC decode; Chrome/Chromium additionally require hardware HEVC and have no software fallback.",
      command: "winget install --id 9NMZLZ57R3T7 --source msstore",
    };
  }
  if (distro === "macos") {
    return {
      title: "macOS: HEVC support",
      text: "HEVC is decoded by VideoToolbox on supported Macs; update macOS and the browser. Safari uses the same platform decoder.",
      command: "",
    };
  }
  return null;
}

export function diagnose(input) {
  const browser = input.browser || "other";
  const distro = input.distro || input.os || "other";
  const version = input.version || "";
  const f = normalizeFeatures(input.features || {});
  const firefoxFamily = ["firefox", "esr", "librewolf", "floorp", "waterfox", "zen"].includes(browser);
  const chromiumFamily = ["chromium", "chrome", "edge", "opera", "vivaldi", "brave", "angelfish"].includes(browser);
  const steps = [];
  const links = [];
  const addCodecStep = () => {
    const step = distroCodecStep(distro, browser);
    if (step) {
      if (step.command !== undefined) {
        step.value = step.command;
        delete step.command;
        step.kind = "command";
      }
      steps.push(step);
    }
    return step || null;
  };

  if (browser === "ladybird") {
    return {
      severity: "warn",
      title: "Ladybird: HEVC software fallback only",
      summary:
        "Ladybird alpha has no WebCodecs. HEVC now plays through libde265 WASM and the raw RGBA renderer (verified), but H.264 has no software decoder yet, so most H.264 files still fail.",
      steps: [
        {
          kind: "text",
          text: "Try an HEVC file (the HEVC sample works). For H.264 and hardware decoding, wait for WebCodecs in Ladybird or use Firefox/Chromium/Safari.",
        },
      ],
      links: [
        ["Ladybird tracker (issue #16)", "https://git.kytech.fr/Kylian/avera-wasm/issues/16"],
        ["Raw frame fallback (issue #17)", "https://git.kytech.fr/Kylian/avera-wasm/issues/17"],
      ],
    };
  }

  if (browser === "epiphany" || browser === "webkitgtk") {
    if (!f.sab) {
      return {
        severity: "warn",
        title: "WebKitGTK: video-only without SharedArrayBuffer",
        summary:
          "SharedArrayBuffer is undefined even when crossOriginIsolated is true. The player now detects this, disables audio, and plays video only; for audio, launch WebKitGTK with JSC_useSharedArrayBuffer=true (test workaround) or wait for the upstream fix.",
        steps: [
          {
            kind: "text",
            text: "Video-only mode is expected. For audio, this is a testing workaround only:",
          },
          {
            kind: "command",
            value: "JSC_useSharedArrayBuffer=true epiphany",
          },
          {
            kind: "text",
            text: "Also install the GStreamer codecs (gst-libav, gst-plugins-good, gst-plugins-bad) or WebCodecs will report no H.264/HEVC support.",
          },
          addCodecStep(),
        ].filter(Boolean),
        links: [
          ["WebKitGTK SAB tutorial", "./webkitgtk-sab.html"],
          ["WebKitGTK SAB tracker (issue #22)", "https://git.kytech.fr/Kylian/avera-wasm/issues/22"],
          ["WebKit/Safari tracker (issue #12)", "https://git.kytech.fr/Kylian/avera-wasm/issues/12"],
        ],
      };
    }
    if (!f.h264 || !f.hevc) {
      steps.push(addCodecStep());
      return {
        severity: f.h264 ? "warn" : "blocked",
        title: f.h264 ? "WebKitGTK: HEVC is missing" : "WebKitGTK: no H.264 codec",
        summary: f.h264
          ? "SAB works; H.264 is available. HEVC may need the full GStreamer codec stack."
          : "SAB works, but WebCodecs reports no H.264 decoder. Install the GStreamer codec packages.",
        steps: steps.filter(Boolean),
        links: [["WebKit/Safari tracker (issue #12)", "https://git.kytech.fr/Kylian/avera-wasm/issues/12"]],
      };
    }
    return {
      severity: "ok",
      title: "WebKitGTK should work",
      summary:
        "SAB, H.264 and HEVC are available. HEVC decodes through WebCodecs (with gst-libav), which is faster than the WASM fallback.",
      steps: [],
      links: [],
    };
  }

  if (firefoxFamily) {
    const v = version || (browser === "esr" ? "153" : "153");
    if (compareVersions(v, "130") < 0) {
      return {
        severity: "blocked",
        title: "This Firefox is too old",
        summary: `Firefox ${v} predates WebCodecs (shipped in Firefox 130). ESR 115 and ESR 128 are affected; the player cannot decode video.`,
        steps: [
          {
            kind: "text",
            text: "Update the browser. On Linux, prefer the current release or the current ESR (153.x in December 2026). Debian oldstable/bullseye may be too old; upgrade the distro or use the Mozilla build.",
          },
          addCodecStep(),
        ].filter(Boolean),
        links: [["Firefox HEVC tracker (issue #10)", "https://git.kytech.fr/Kylian/avera-wasm/issues/10"]],
      };
    }
    if (!f.videoDecoder || !f.videoFrame) {
      const likelyRfp = browser === "librewolf" || (!f.videoDecoder && f.sab);
      if (likelyRfp) {
        return {
          severity: "blocked",
          title: "Fingerprinting protection is hiding WebCodecs",
          summary:
            "Firefox is recent enough, but Resist Fingerprinting (RFP) removes VideoDecoder entirely; the FPP WebCodecs target does the same. This is the LibreWolf default.",
          steps: [
            {
              kind: "text",
              text: "LibreWolf, recommended: keep RFP and exempt only the player hostname (hostname only, comma-separated), then enable the HEVC pref.",
            },
            pref("privacy.resistFingerprinting.exemptedDomains = player.example.com\ndom.media.webcodecs.h265.enabled = true"),
            {
              kind: "text",
              text: "Global alternative: disable RFP for all sites and remove the WebCodecs target from FPP. This reduces fingerprinting protection.",
            },
            pref("privacy.resistFingerprinting = false\nprivacy.fingerprintingProtection.overrides = +AllTargets,-CSSPrefersColorScheme,-WebCodecs\ndom.media.webcodecs.h265.enabled = true"),
          ],
          links: [["RFP/FPP tracker (issue #11)", "https://git.kytech.fr/Kylian/avera-wasm/issues/11"]],
        };
      }
      return {
        severity: "blocked",
        title: "WebCodecs is unavailable",
        summary:
          "VideoDecoder/VideoFrame are missing although the version looks recent. Check that the build is genuine and that fingerprinting protection is not hiding WebCodecs.",
        steps: [{ kind: "text", text: "Update the browser or reset its privacy settings, then reload this page." }],
        links: [],
      };
    }
    if (!f.h264) {
      return {
        severity: "warn",
        title: "H.264 decoder missing",
        summary:
          "WebCodecs exists but reports no H.264 decoder. This is usually a codec packaging issue (an older build or a platform build without H.264); Fedora 45 Firefox/Chromium already pass H.264.",
        steps: [addCodecStep()].filter(Boolean),
        links: [],
      };
    }
    if (!f.hevc) {
      return {
        severity: "warn",
        title: "H.264 works; HEVC falls back to software",
        summary:
          "HEVC is not exposed by WebCodecs, so the player uses libde265 in WASM (~17–20 fps for 1080p/4K). Enabling the hidden pref lets Firefox use the platform HEVC decoder when one exists.",
        steps: [
          { kind: "text", text: "Firefox/ESR/Floorp/Zen: open about:config, accept the warning, set this pref to true, then reload this page." },
          pref("dom.media.webcodecs.h265.enabled = true"),
          { kind: "text", text: "Waterfox already enables it by default. Check about:support → Codec Support for HEVC. Without a platform decoder the WASM fallback remains." },
          addCodecStep(),
        ].filter(Boolean),
        links: [["Firefox HEVC tracker (issue #10)", "https://git.kytech.fr/Kylian/avera-wasm/issues/10"]],
      };
    }
    return {
      severity: "ok",
      title: "Firefox family: H.264 and HEVC are available",
      summary: "WebCodecs exposes both H.264 and HEVC. Playback should use hardware decoding when the platform provides it.",
      steps: [],
      links: [],
    };
  }

  if (chromiumFamily) {
    if (compareVersions(version || "159", "94") < 0) {
      return {
        severity: "blocked",
        title: "This Chromium is too old",
        summary: `Chromium ${version} predates WebCodecs (Chromium 94). Update the browser.`,
        steps: [addCodecStep()].filter(Boolean),
        links: [],
      };
    }
    if (!f.h264) {
      return {
        severity: "warn",
        title: "Chromium: H.264/AAC codecs are missing",
        summary:
          "Chromium builds can omit proprietary codecs depending on the distro/build. Fedora 45 Chromium 158 and Debian 13 Chromium 156 tested with H.264/AAC. HEVC is not exposed on Linux Chromium/Opera/Vivaldi; the player uses the WASM fallback.",
        steps: [addCodecStep()].filter(Boolean),
        links: [["Chromium/Opera tracker (issue #13)", "https://git.kytech.fr/Kylian/avera-wasm/issues/13"]],
      };
    }
    if (!f.hevc) {
      return {
        severity: "warn",
        title: "H.264 works; HEVC uses the WASM fallback",
        summary:
          "Chromium/Opera/Vivaldi on Linux generally do not expose HEVC through WebCodecs, even with hardware HEVC support in the OS. H.264 is fine; HEVC plays at ~17–20 fps in software.",
        steps: [
          { kind: "text", text: "If you need smooth HEVC on Linux: use Firefox/ESR/Floorp/Zen with dom.media.webcodecs.h265.enabled=true, or Waterfox (enabled by default). WebKitGTK also works but needs the SAB workaround." },
          { kind: "text", text: "On macOS, Chromium can use the platform HEVC decoder; on Windows it needs a GPU with hardware HEVC (no software fallback)." },
          ...(distro === "windows" ? [addCodecStep()].filter(Boolean) : []),
        ],
        links: [["Chromium/Opera tracker (issue #13)", "https://git.kytech.fr/Kylian/avera-wasm/issues/13"]],
      };
    }
    return {
      severity: "ok",
      title: "Chromium family: H.264 and HEVC are available",
      summary: "Both codecs are exposed; playback should be hardware-accelerated when supported.",
      steps: [],
      links: [],
    };
  }

  if (browser === "safari") {
    if (compareVersions(version || "16", "16.4") < 0) {
      return {
        severity: "blocked",
        title: "Safari is too old",
        summary: `Safari ${version} predates WebCodecs VideoDecoder (Safari 16.4). Update macOS/iOS or the browser.`,
        steps: [{ kind: "text", text: "Update the OS and Safari, then reload this page." }],
        links: [["WebKit/Safari tracker (issue #12)", "https://git.kytech.fr/Kylian/avera-wasm/issues/12"]],
      };
    }
    if (!f.videoDecoder || !f.sab) {
      return {
        severity: "blocked",
        title: "Safari is missing a required API",
        summary:
          "VideoDecoder or SharedArrayBuffer is unavailable. Check that the page is served over HTTPS/localhost with COOP/COEP and that Safari is current.",
        steps: [{ kind: "text", text: "Update Safari/macOS. The player requires WebCodecs VideoDecoder and cross-origin-isolated SharedArrayBuffer." }],
        links: [["WebKit/Safari tracker (issue #12)", "https://git.kytech.fr/Kylian/avera-wasm/issues/12"]],
      };
    }
    if (!f.audioDecoder) {
      return {
        severity: "warn",
        title: "Safari 17.x: video-only with AAC/Opus audio",
        summary:
          "Safari 17.3 has VideoDecoder but no AudioDecoder, and the LibAV fallback does not cover AAC/Opus yet. The player now continues in video-only mode with a notice instead of aborting; update to Safari 18.7/26 for audio.",
        steps: [
          { kind: "text", text: "Video-only playback is expected on Safari 17.x. Update macOS/Safari for native AudioDecoder; Safari 26.4 exposes AudioDecoder, AAC and HEVC WebCodecs." },
        ],
        links: [["Safari audio tracker (issue #21)", "https://git.kytech.fr/Kylian/avera-wasm/issues/21"]],
      };
    }
    if (!f.hevc) {
      return {
        severity: "warn",
        title: "Safari: HEVC is not exposed",
        summary: "VideoDecoder is available but HEVC is missing; HEVC falls back to libde265 WASM. Check the hardware/OS decoder.",
        steps: [{ kind: "text", text: "Update macOS/iOS and check that the device supports HEVC hardware decoding." }],
        links: [["WebKit/Safari tracker (issue #12)", "https://git.kytech.fr/Kylian/avera-wasm/issues/12"]],
      };
    }
    return {
      severity: "ok",
      title: "Safari should work",
      summary: "VideoDecoder, AudioDecoder and HEVC are available; playback uses VideoToolbox when supported.",
      steps: [],
      links: [],
    };
  }

  if (!f.videoDecoder) {
    return {
      severity: "blocked",
      title: "This browser does not support WebCodecs",
      summary:
        "VideoDecoder is missing, so the player cannot decode video. Update the browser or use Firefox/Chromium/Safari.",
      steps: [addCodecStep()].filter(Boolean),
      links: [],
    };
  }
  return {
    severity: "warn",
    title: "Unknown browser",
    summary:
      "WebCodecs is present, but this browser is not in the matrix. If playback fails, check the detected capabilities below and update the browser.",
    steps: [addCodecStep()].filter(Boolean),
    links: [],
  };
}

// --- interactive Linux HEVC wizard -----------------------------------------
export const GPUS = [
  ["auto", "Auto-detect / not sure"],
  ["intel", "Intel (iGPU)"],
  ["amd", "AMD (Radeon)"],
  ["nvidia", "NVIDIA"],
  ["software", "Software / llvmpipe"],
  ["other", "Other / unknown"],
];

export const SESSIONS = [
  ["auto", "Auto / not sure"],
  ["wayland", "Wayland"],
  ["x11", "X11"],
];

export function detectGpu(renderer = "") {
  const s = String(renderer).toLowerCase();
  if (/llvmpipe|softpipe|swiftshader|software/i.test(s)) return "software";
  if (/nvidia|nouveau|geforce|quadro|rtx/i.test(s)) return "nvidia";
  if (/amd|radeon|ati |gcn|rdna/i.test(s)) return "amd";
  if (/intel|mesa intel|iris|uhd|hd graphics/i.test(s)) return "intel";
  return "other";
}

function linuxPackages(distro, gpu) {
  const p = {
    arch: {
      intel: "sudo pacman -S libva-utils intel-media-driver\n# older Intel (Gen7/8): libva-intel-driver",
      amd: "sudo pacman -S libva-utils libva-mesa-driver",
      nvidia: "sudo pacman -S libva-utils libva-nvidia-driver",
      software: "sudo pacman -S libva-utils mesa",
    },
    fedora: {
      intel: "sudo dnf install libva-utils intel-media-driver",
      amd: "sudo dnf install libva-utils mesa-va-drivers",
      nvidia: "sudo dnf install libva-utils libva-nvidia-driver\n# libva-nvidia-driver is in RPM Fusion; enable it first if needed.",
      software: "sudo dnf install libva-utils mesa-dri-drivers",
    },
    debian: {
      intel: "sudo apt install vainfo intel-media-va-driver-non-free\n# older Intel: intel-media-va-driver or i965-va-driver",
      amd: "sudo apt install vainfo mesa-va-drivers",
      nvidia: "sudo apt install vainfo libnvidia-vaapi-driver\n# package name can be libva-nvidia-driver on some releases",
      software: "sudo apt install vainfo mesa-va-drivers",
    },
    ubuntu: {
      intel: "sudo apt install vainfo intel-media-va-driver-non-free\n# older Intel: intel-media-va-driver or i965-va-driver",
      amd: "sudo apt install vainfo mesa-va-drivers",
      nvidia: "sudo apt install vainfo libnvidia-vaapi-driver\n# package name can be libva-nvidia-driver on some releases",
      software: "sudo apt install vainfo mesa-va-drivers",
    },
    opensuse: {
      intel: "sudo zypper install libva-utils intel-media-driver",
      amd: "sudo zypper install libva-utils libva-vdpau-driver",
      nvidia: "sudo zypper install libva-utils nvidia-vaapi-driver\n# enable the NVIDIA/Packman repository if the package is missing",
      software: "sudo zypper install libva-utils Mesa",
    },
  };
  return p[distro]?.[gpu] ?? [
    "# Package names vary by distribution. Search for:",
    "#   vainfo, libva, intel-media-driver / mesa-va-drivers / nvidia-vaapi-driver",
  ].join("\n");
}

function linuxDriverHint(gpu) {
  if (gpu === "intel") return "LIBVA_DRIVER_NAME=iHD vainfo\n# very old Intel: LIBVA_DRIVER_NAME=i965 vainfo";
  if (gpu === "amd") return "LIBVA_DRIVER_NAME=radeonsi vainfo";
  if (gpu === "nvidia") return "LIBVA_DRIVER_NAME=nvidia vainfo\n# nvidia-vaapi-driver may also need: NVD_BACKEND=direct";
  if (gpu === "software") return "# llvmpipe/SwiftShader: no hardware HEVC; use the WASM fallback.";
  return "vainfo\n# If it fails, try LIBVA_DRIVER_NAME=iHD / radeonsi / nvidia.";
}

function chromiumFlags(gpu, session) {
  const lines = [
    "# Try ONE line at a time, then restart Chromium. Remove it if it breaks rendering.",
    "chromium --enable-features=VaapiVideoDecodeLinuxGL",
    "chromium --enable-features=VaapiVideoDecoder --use-gl=angle --use-angle=gl",
  ];
  if (session === "wayland") {
    lines.push("# Wayland: if the GL path is unstable, try --ozone-platform=wayland with the same feature.");
  }
  if (gpu === "nvidia") {
    lines.push("# NVIDIA: nvidia-vaapi-driver often needs NVD_BACKEND=direct in the environment.");
  }
  return lines.join("\n");
}

/**
 * Interactive Linux HEVC setup wizard. Returns null outside the useful scope.
 * Steps use the same shape as diagnose(): kind "command" or "prefs".
 */
export function hevcGuide(input = {}) {
  const browser = input.browser || "other";
  const distro = input.distro || "linux-other";
  const gpu = input.gpu && input.gpu !== "auto" ? input.gpu : "other";
  const session = input.session || "auto";
  const firefox = ["firefox", "esr", "librewolf", "floorp", "waterfox", "zen"].includes(browser);
  const chromium = ["chromium", "chrome", "edge", "opera", "vivaldi", "brave", "angelfish"].includes(browser);
  if (!["arch", "debian", "ubuntu", "fedora", "opensuse", "linux-other"].includes(distro)) return null;
  if (!firefox && !chromium) return null;

  const steps = [];
  steps.push({
    title: "1. Identify the GPU and the driver in use",
    text: "Run these commands in a terminal. The kernel driver line matters: i915/xe = Intel, amdgpu = AMD, nvidia/nouveau = NVIDIA.",
    kind: "command",
    value: "lspci -nnk | grep -A3 -E 'VGA|3D|Display'\necho \"session: $XDG_SESSION_TYPE\"\nglxinfo -B 2>/dev/null | head -20",
  });

  if (gpu === "other") {
    steps.push({
      title: "2. Choose your GPU above",
      text: "The wizard needs the vendor to pick the VA-API package. If you are unsure, paste the `lspci` output into a search or use the auto-detected value.",
    });
  } else {
    steps.push({
      title: `2. Install the VA-API driver (${gpu})`,
      text: "This is the piece that exposes HEVC decoding to the browser. Package names differ slightly by release; nothing here changes your media files.",
      kind: "command",
      value: linuxPackages(distro, gpu),
    });
    steps.push({
      title: "3. Verify that VA-API exposes HEVC",
      text: "Expected: VAProfileHEVCMain and/or VAProfileHEVCMain10. If vainfo fails, try the driver hint below.",
      kind: "command",
      value: "vainfo\n# expected profiles include VAProfileHEVCMain / VAProfileHEVCMain10\n" + linuxDriverHint(gpu),
    });
  }

  if (chromium) {
    steps.push({
      title: "4. Check Chromium before changing flags",
      text: "Open chrome://gpu and search for `Video Acceleration Information`. You want `Decode hevc main` (and main10). Then open chrome://media-internals while playing: the decoder should be `VaapiVideoDecoder`, not `FFmpegVideoDecoder`.",
      kind: "command",
      value: "chrome://gpu\nchrome://media-internals",
    });
    steps.push({
      title: "5. Only if chrome://gpu still says software",
      text: "Chromium on Linux only supports HEVC through VA-API. These flags are version-dependent; test one at a time and keep a note of what you changed.",
      kind: "command",
      value: chromiumFlags(gpu, session),
    });
    steps.push({
      title: "6. If it still fails",
      text: "Copy these values into a bug report: GPU model, kernel driver, `vainfo` output, the `Decode hevc` line from chrome://gpu, Chromium version and session type. That is enough to tell driver vs browser gating apart.",
      kind: "command",
      value: "chromium --version\nuname -r\nvainfo | grep -i hevc",
    });
  } else {
    steps.push({
      title: "4. Enable HEVC in Firefox",
      text: "Firefox 137+ enables HEVC playback on Linux by default, but WebCodecs HEVC is behind a second pref. Open about:config, accept the risk, search each key, set it to true, then reload the player.",
      kind: "prefs",
      value: "media.hevc.enabled = true\ndom.media.webcodecs.h265.enabled = true",
    });
    steps.push({
      title: "5. Verify in about:support",
      text: "Open about:support → Media → Codec Support. HEVC should report hardware decoding supported when VA-API is working. If the pref is missing entirely, the Firefox build is too old or a fork hid it.",
      kind: "command",
      value: "about:support\n# Media → Codec Support → HEVC: Hardware Decoding",
    });
    steps.push({
      title: "6. Forks (LibreWolf, Floorp, Waterfox, Zen)",
      text: "They share the Firefox keys, but RFP/FPP can hide WebCodecs or reset prefs. Exempt only the player hostname, or select the fork above for the exact keys.",
    });
  }

  steps.push({
    title: "Nothing is permanent",
    text: "Remove the package or the flag and set the pref back to false to undo everything. A software fallback is still available in the player, so a failed attempt does not break playback.",
  });

  return {
    title: firefox ? "Firefox HEVC checklist (Linux)" : "Chromium HEVC checklist (Linux)",
    summary: "Follow the steps in order. Each command is copy/paste; stop as soon as the player reports hardware HEVC.",
    steps,
    animation: firefox ? "./hevc-about-config.webp" : null,
    links: [["Chromium HEVC guide", "https://github.com/StaZhu/enable-chromium-hevc-hardware-decoding"]],
  };
}
