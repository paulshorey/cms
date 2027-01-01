import { lazy, Suspense } from "react";
import type { PopupProps } from "@gravity-ui/uikit";

// The worker caches every built asset for offline use. Load the popup code
// on demand so opening the editor still has a small initial bundle.
const LazyPopup = lazy(async () => {
  const { Popup, ThemeProvider } = await import("@gravity-ui/uikit");
  return {
    default: (props: PopupProps) => (
      <ThemeProvider theme="light">
        <Popup {...props} />
      </ThemeProvider>
    ),
  };
});

export function MenuPopup(props: PopupProps) {
  return (
    <Suspense fallback={null}>
      <LazyPopup {...props} />
    </Suspense>
  );
}
