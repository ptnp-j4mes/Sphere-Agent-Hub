import { Image } from "expo-image";
import type { ColorValue } from "react-native";

import { T3_CODE_BRAND_MARK_SOURCE } from "./brandAssets";

/** Displays the Sphere Agent Hub app icon at the requested size. */
export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Image
      source={T3_CODE_BRAND_MARK_SOURCE}
      accessibilityLabel="Sphere Agent Hub"
      style={{
        height: props.height,
        width: props.height,
        borderRadius: props.height * 0.2,
      }}
    />
  );
}
