import { useEffect, useRef } from 'react';
import {
  getIntensityMultiplier,
  getSpeedMultiplier,
  type AnimationIntensity,
  type AnimationSpeed,
  type BackgroundAnimationStyle,
  type ColorSchemeId,
  type ResolvedTheme,
} from '@/utils/appearance';

type RGB = [number, number, number];

interface ThemePalette {
  orbs: RGB[];
  ringPrimary: RGB;
  ringSecondary: RGB;
  circleFill: RGB;
  circleAlt: RGB;
  circleStroke: RGB;
  waveColors: RGB[];
  dotBase: RGB;
  dotHighlight: RGB;
  auroraColors: RGB[];
  nodeColor: RGB;
  nodeHighlight: RGB;
  ripplePrimary: RGB;
  rippleSecondary: RGB;
  baseAlpha: number;
}

const DARK_PALETTES: Record<ColorSchemeId, ThemePalette> = {
  default: {
    orbs: [
      [86, 124, 141],
      [138, 186, 212],
      [52, 82, 110],
      [200, 217, 230],
      [70, 105, 120],
    ],
    ringPrimary: [168, 204, 224],
    ringSecondary: [86, 124, 141],
    circleFill: [168, 204, 224],
    circleAlt: [86, 124, 141],
    circleStroke: [216, 232, 244],
    waveColors: [
      [86, 124, 141],
      [122, 166, 189],
      [200, 217, 230],
      [58, 92, 116],
    ],
    dotBase: [168, 198, 218],
    dotHighlight: [224, 238, 248],
    auroraColors: [
      [76, 152, 178],
      [128, 196, 218],
      [86, 124, 168],
      [192, 224, 238],
    ],
    nodeColor: [152, 192, 214],
    nodeHighlight: [226, 242, 250],
    ripplePrimary: [168, 208, 228],
    rippleSecondary: [86, 134, 156],
    baseAlpha: 1,
  },
  ocean: {
    orbs: [
      [44, 113, 140],
      [96, 192, 218],
      [24, 72, 104],
      [180, 224, 239],
      [54, 154, 174],
    ],
    ringPrimary: [132, 210, 232],
    ringSecondary: [44, 124, 156],
    circleFill: [128, 206, 228],
    circleAlt: [44, 118, 148],
    circleStroke: [204, 238, 248],
    waveColors: [
      [44, 113, 140],
      [82, 176, 204],
      [172, 222, 238],
      [24, 78, 108],
    ],
    dotBase: [118, 192, 216],
    dotHighlight: [212, 244, 252],
    auroraColors: [
      [38, 164, 196],
      [92, 212, 224],
      [44, 113, 172],
      [178, 232, 244],
    ],
    nodeColor: [120, 198, 220],
    nodeHighlight: [216, 246, 252],
    ripplePrimary: [136, 216, 238],
    rippleSecondary: [44, 128, 158],
    baseAlpha: 1,
  },
  ember: {
    orbs: [
      [156, 89, 62],
      [216, 144, 102],
      [96, 52, 42],
      [232, 198, 176],
      [186, 108, 72],
    ],
    ringPrimary: [228, 178, 142],
    ringSecondary: [156, 89, 62],
    circleFill: [224, 168, 132],
    circleAlt: [156, 89, 62],
    circleStroke: [244, 216, 196],
    waveColors: [
      [156, 89, 62],
      [196, 128, 92],
      [232, 192, 162],
      [108, 60, 48],
    ],
    dotBase: [212, 158, 128],
    dotHighlight: [246, 222, 202],
    auroraColors: [
      [188, 102, 68],
      [232, 162, 112],
      [148, 74, 62],
      [242, 206, 178],
    ],
    nodeColor: [218, 162, 128],
    nodeHighlight: [248, 226, 208],
    ripplePrimary: [232, 180, 146],
    rippleSecondary: [164, 96, 68],
    baseAlpha: 1,
  },
  forest: {
    orbs: [
      [62, 109, 86],
      [112, 178, 142],
      [34, 72, 54],
      [191, 224, 206],
      [76, 142, 112],
    ],
    ringPrimary: [156, 210, 180],
    ringSecondary: [62, 118, 90],
    circleFill: [148, 206, 176],
    circleAlt: [62, 116, 88],
    circleStroke: [214, 238, 224],
    waveColors: [
      [62, 109, 86],
      [98, 162, 130],
      [184, 220, 198],
      [38, 78, 60],
    ],
    dotBase: [138, 192, 164],
    dotHighlight: [218, 242, 228],
    auroraColors: [
      [56, 148, 108],
      [112, 202, 156],
      [62, 124, 116],
      [186, 228, 204],
    ],
    nodeColor: [144, 198, 168],
    nodeHighlight: [220, 244, 230],
    ripplePrimary: [162, 214, 186],
    rippleSecondary: [66, 124, 94],
    baseAlpha: 1,
  },
  plum: {
    orbs: [
      [110, 79, 138],
      [168, 124, 202],
      [68, 44, 96],
      [220, 204, 239],
      [136, 94, 168],
    ],
    ringPrimary: [204, 174, 230],
    ringSecondary: [118, 82, 152],
    circleFill: [196, 164, 224],
    circleAlt: [118, 82, 152],
    circleStroke: [232, 218, 246],
    waveColors: [
      [110, 79, 138],
      [152, 112, 186],
      [216, 196, 236],
      [76, 52, 104],
    ],
    dotBase: [188, 156, 216],
    dotHighlight: [236, 224, 248],
    auroraColors: [
      [132, 88, 176],
      [188, 136, 216],
      [96, 78, 164],
      [224, 202, 242],
    ],
    nodeColor: [194, 162, 222],
    nodeHighlight: [238, 226, 250],
    ripplePrimary: [208, 178, 232],
    rippleSecondary: [118, 84, 152],
    baseAlpha: 1,
  },
  graphite: {
    orbs: [
      [84, 92, 106],
      [148, 158, 174],
      [52, 58, 68],
      [208, 213, 221],
      [104, 114, 130],
    ],
    ringPrimary: [188, 196, 208],
    ringSecondary: [96, 104, 118],
    circleFill: [182, 190, 202],
    circleAlt: [96, 106, 120],
    circleStroke: [224, 228, 234],
    waveColors: [
      [84, 92, 106],
      [128, 138, 152],
      [198, 204, 214],
      [60, 66, 76],
    ],
    dotBase: [164, 172, 184],
    dotHighlight: [232, 236, 242],
    auroraColors: [
      [102, 114, 132],
      [164, 174, 188],
      [78, 88, 104],
      [212, 218, 226],
    ],
    nodeColor: [172, 180, 192],
    nodeHighlight: [234, 238, 244],
    ripplePrimary: [192, 198, 210],
    rippleSecondary: [98, 108, 122],
    baseAlpha: 1,
  },
  cyber: {
    orbs: [
      [13, 143, 174],
      [64, 216, 240],
      [24, 58, 118],
      [126, 239, 255],
      [14, 108, 168],
    ],
    ringPrimary: [110, 232, 250],
    ringSecondary: [18, 138, 176],
    circleFill: [88, 224, 246],
    circleAlt: [18, 128, 172],
    circleStroke: [196, 248, 255],
    waveColors: [
      [13, 143, 174],
      [52, 202, 228],
      [126, 239, 255],
      [22, 62, 116],
    ],
    dotBase: [72, 196, 224],
    dotHighlight: [196, 248, 255],
    auroraColors: [
      [14, 168, 204],
      [96, 234, 248],
      [34, 96, 184],
      [168, 244, 255],
    ],
    nodeColor: [84, 212, 238],
    nodeHighlight: [212, 250, 255],
    ripplePrimary: [116, 236, 255],
    rippleSecondary: [18, 132, 178],
    baseAlpha: 1,
  },
  sunset: {
    orbs: [
      [196, 83, 100],
      [238, 142, 102],
      [112, 46, 84],
      [255, 208, 170],
      [214, 104, 112],
    ],
    ringPrimary: [252, 186, 148],
    ringSecondary: [196, 83, 100],
    circleFill: [248, 174, 138],
    circleAlt: [196, 83, 100],
    circleStroke: [255, 226, 206],
    waveColors: [
      [196, 83, 100],
      [228, 128, 104],
      [255, 204, 162],
      [118, 48, 86],
    ],
    dotBase: [232, 152, 132],
    dotHighlight: [255, 226, 198],
    auroraColors: [
      [214, 88, 108],
      [246, 154, 112],
      [148, 62, 112],
      [255, 212, 174],
    ],
    nodeColor: [242, 162, 136],
    nodeHighlight: [255, 232, 212],
    ripplePrimary: [255, 196, 156],
    rippleSecondary: [204, 88, 106],
    baseAlpha: 1,
  },
  amber: {
    orbs: [
      [170, 119, 34],
      [224, 172, 76],
      [96, 66, 24],
      [245, 217, 150],
      [194, 138, 44],
    ],
    ringPrimary: [242, 204, 126],
    ringSecondary: [176, 122, 34],
    circleFill: [236, 192, 112],
    circleAlt: [176, 122, 34],
    circleStroke: [252, 234, 188],
    waveColors: [
      [170, 119, 34],
      [208, 154, 62],
      [244, 214, 146],
      [112, 76, 28],
    ],
    dotBase: [218, 174, 96],
    dotHighlight: [252, 234, 186],
    auroraColors: [
      [198, 136, 40],
      [240, 192, 94],
      [152, 96, 36],
      [248, 224, 164],
    ],
    nodeColor: [228, 184, 104],
    nodeHighlight: [252, 236, 196],
    ripplePrimary: [244, 208, 134],
    rippleSecondary: [182, 126, 38],
    baseAlpha: 1,
  },
  rose: {
    orbs: [
      [161, 76, 110],
      [216, 134, 166],
      [92, 42, 68],
      [242, 200, 216],
      [184, 96, 132],
    ],
    ringPrimary: [236, 176, 200],
    ringSecondary: [164, 78, 114],
    circleFill: [228, 164, 190],
    circleAlt: [164, 78, 114],
    circleStroke: [248, 220, 232],
    waveColors: [
      [161, 76, 110],
      [198, 116, 148],
      [240, 196, 212],
      [104, 48, 76],
    ],
    dotBase: [218, 152, 178],
    dotHighlight: [250, 224, 234],
    auroraColors: [
      [184, 86, 126],
      [230, 148, 182],
      [128, 62, 108],
      [246, 206, 222],
    ],
    nodeColor: [224, 158, 186],
    nodeHighlight: [252, 228, 238],
    ripplePrimary: [238, 182, 204],
    rippleSecondary: [172, 84, 120],
    baseAlpha: 1,
  },
  nord: {
    orbs: [
      [88, 124, 166],
      [136, 172, 212],
      [48, 72, 104],
      [215, 229, 242],
      [106, 144, 188],
    ],
    ringPrimary: [178, 206, 232],
    ringSecondary: [88, 124, 166],
    circleFill: [168, 198, 226],
    circleAlt: [88, 124, 166],
    circleStroke: [224, 236, 248],
    waveColors: [
      [88, 124, 166],
      [124, 160, 200],
      [208, 224, 240],
      [56, 82, 116],
    ],
    dotBase: [158, 188, 218],
    dotHighlight: [228, 238, 248],
    auroraColors: [
      [94, 136, 184],
      [148, 188, 224],
      [74, 112, 156],
      [212, 230, 246],
    ],
    nodeColor: [162, 194, 224],
    nodeHighlight: [232, 242, 250],
    ripplePrimary: [184, 210, 236],
    rippleSecondary: [92, 132, 176],
    baseAlpha: 1,
  },
  retro: {
    orbs: [
      [139, 61, 217],
      [94, 234, 212],
      [76, 36, 132],
      [192, 132, 252],
      [64, 186, 198],
    ],
    ringPrimary: [110, 231, 216],
    ringSecondary: [156, 84, 232],
    circleFill: [176, 124, 248],
    circleAlt: [92, 220, 208],
    circleStroke: [224, 250, 246],
    waveColors: [
      [139, 61, 217],
      [96, 188, 218],
      [110, 231, 216],
      [82, 42, 146],
    ],
    dotBase: [162, 120, 232],
    dotHighlight: [156, 244, 234],
    auroraColors: [
      [148, 66, 228],
      [104, 228, 214],
      [192, 86, 196],
      [196, 156, 252],
    ],
    nodeColor: [152, 218, 224],
    nodeHighlight: [228, 252, 248],
    ripplePrimary: [110, 231, 216],
    rippleSecondary: [168, 96, 242],
    baseAlpha: 1,
  },
};

const LIGHT_PALETTES: Record<ColorSchemeId, ThemePalette> = {
  default: {
    orbs: [
      [140, 148, 106],
      [182, 150, 120],
      [105, 114, 84],
      [167, 173, 137],
      [146, 115, 92],
    ],
    ringPrimary: [96, 106, 76],
    ringSecondary: [146, 115, 92],
    circleFill: [122, 130, 94],
    circleAlt: [168, 138, 110],
    circleStroke: [86, 94, 68],
    waveColors: [
      [105, 114, 84],
      [140, 145, 108],
      [168, 138, 110],
      [122, 130, 96],
    ],
    dotBase: [96, 106, 78],
    dotHighlight: [72, 82, 54],
    auroraColors: [
      [124, 136, 94],
      [172, 146, 112],
      [105, 118, 92],
      [158, 166, 128],
    ],
    nodeColor: [102, 112, 82],
    nodeHighlight: [68, 76, 50],
    ripplePrimary: [96, 106, 76],
    rippleSecondary: [148, 118, 94],
    baseAlpha: 0.92,
  },
  ocean: {
    orbs: [
      [96, 156, 180],
      [136, 188, 205],
      [48, 116, 142],
      [114, 176, 194],
      [62, 136, 156],
    ],
    ringPrimary: [44, 108, 134],
    ringSecondary: [78, 148, 168],
    circleFill: [72, 138, 164],
    circleAlt: [124, 178, 194],
    circleStroke: [36, 96, 120],
    waveColors: [
      [44, 108, 134],
      [78, 144, 168],
      [116, 172, 190],
      [56, 124, 148],
    ],
    dotBase: [44, 106, 130],
    dotHighlight: [26, 76, 98],
    auroraColors: [
      [54, 132, 158],
      [112, 178, 196],
      [44, 108, 146],
      [136, 192, 206],
    ],
    nodeColor: [44, 108, 134],
    nodeHighlight: [24, 74, 96],
    ripplePrimary: [40, 104, 130],
    rippleSecondary: [82, 150, 172],
    baseAlpha: 0.9,
  },
  ember: {
    orbs: [
      [204, 144, 108],
      [182, 118, 88],
      [138, 75, 50],
      [212, 172, 138],
      [166, 102, 74],
    ],
    ringPrimary: [138, 75, 50],
    ringSecondary: [184, 122, 88],
    circleFill: [176, 114, 84],
    circleAlt: [204, 156, 122],
    circleStroke: [126, 68, 46],
    waveColors: [
      [138, 75, 50],
      [172, 108, 78],
      [198, 146, 112],
      [154, 92, 66],
    ],
    dotBase: [138, 78, 56],
    dotHighlight: [104, 52, 34],
    auroraColors: [
      [168, 98, 68],
      [206, 148, 112],
      [142, 78, 62],
      [192, 138, 104],
    ],
    nodeColor: [138, 78, 54],
    nodeHighlight: [98, 48, 30],
    ripplePrimary: [138, 75, 50],
    rippleSecondary: [186, 124, 92],
    baseAlpha: 0.9,
  },
  forest: {
    orbs: [
      [112, 158, 132],
      [143, 181, 159],
      [53, 97, 75],
      [126, 170, 144],
      [78, 126, 102],
    ],
    ringPrimary: [53, 97, 75],
    ringSecondary: [96, 146, 118],
    circleFill: [84, 134, 108],
    circleAlt: [132, 172, 148],
    circleStroke: [44, 86, 66],
    waveColors: [
      [53, 97, 75],
      [84, 134, 108],
      [122, 166, 140],
      [66, 114, 90],
    ],
    dotBase: [56, 102, 78],
    dotHighlight: [32, 70, 50],
    auroraColors: [
      [62, 124, 94],
      [118, 168, 142],
      [52, 106, 92],
      [138, 182, 156],
    ],
    nodeColor: [56, 102, 78],
    nodeHighlight: [30, 68, 48],
    ripplePrimary: [53, 97, 75],
    rippleSecondary: [98, 148, 120],
    baseAlpha: 0.9,
  },
  plum: {
    orbs: [
      [158, 128, 184],
      [184, 158, 206],
      [93, 65, 119],
      [170, 142, 194],
      [124, 94, 152],
    ],
    ringPrimary: [93, 65, 119],
    ringSecondary: [148, 118, 176],
    circleFill: [134, 102, 162],
    circleAlt: [176, 150, 198],
    circleStroke: [82, 56, 106],
    waveColors: [
      [93, 65, 119],
      [128, 96, 156],
      [164, 136, 188],
      [108, 78, 134],
    ],
    dotBase: [96, 68, 122],
    dotHighlight: [66, 42, 90],
    auroraColors: [
      [116, 82, 148],
      [168, 136, 194],
      [92, 68, 132],
      [178, 150, 202],
    ],
    nodeColor: [96, 68, 122],
    nodeHighlight: [62, 40, 86],
    ripplePrimary: [93, 65, 119],
    rippleSecondary: [148, 118, 176],
    baseAlpha: 0.9,
  },
  graphite: {
    orbs: [
      [148, 154, 164],
      [172, 178, 186],
      [84, 90, 98],
      [158, 164, 172],
      [114, 120, 128],
    ],
    ringPrimary: [78, 84, 94],
    ringSecondary: [128, 134, 144],
    circleFill: [112, 118, 128],
    circleAlt: [158, 164, 172],
    circleStroke: [68, 74, 84],
    waveColors: [
      [78, 84, 94],
      [112, 118, 128],
      [152, 158, 168],
      [92, 98, 108],
    ],
    dotBase: [82, 88, 98],
    dotHighlight: [46, 52, 60],
    auroraColors: [
      [96, 104, 114],
      [148, 154, 164],
      [78, 86, 96],
      [168, 174, 182],
    ],
    nodeColor: [82, 88, 98],
    nodeHighlight: [42, 48, 56],
    ripplePrimary: [78, 84, 94],
    rippleSecondary: [132, 138, 148],
    baseAlpha: 0.88,
  },
  cyber: {
    orbs: [
      [76, 188, 214],
      [11, 113, 140],
      [34, 154, 184],
      [112, 208, 228],
      [26, 128, 168],
    ],
    ringPrimary: [11, 113, 140],
    ringSecondary: [46, 168, 196],
    circleFill: [56, 168, 196],
    circleAlt: [108, 202, 222],
    circleStroke: [10, 96, 122],
    waveColors: [
      [11, 113, 140],
      [44, 158, 188],
      [96, 194, 214],
      [26, 134, 168],
    ],
    dotBase: [18, 114, 142],
    dotHighlight: [8, 76, 98],
    auroraColors: [
      [28, 148, 178],
      [84, 194, 216],
      [16, 112, 156],
      [112, 208, 226],
    ],
    nodeColor: [18, 116, 144],
    nodeHighlight: [8, 76, 98],
    ripplePrimary: [11, 113, 140],
    rippleSecondary: [56, 174, 202],
    baseAlpha: 0.9,
  },
  sunset: {
    orbs: [
      [230, 148, 118],
      [196, 83, 100],
      [216, 118, 108],
      [240, 182, 138],
      [176, 78, 96],
    ],
    ringPrimary: [168, 60, 78],
    ringSecondary: [218, 128, 98],
    circleFill: [204, 108, 104],
    circleAlt: [232, 164, 126],
    circleStroke: [148, 52, 68],
    waveColors: [
      [168, 60, 78],
      [206, 106, 98],
      [232, 158, 120],
      [182, 84, 96],
    ],
    dotBase: [164, 68, 82],
    dotHighlight: [116, 38, 52],
    auroraColors: [
      [192, 86, 96],
      [232, 152, 116],
      [164, 68, 96],
      [228, 144, 120],
    ],
    nodeColor: [166, 68, 82],
    nodeHighlight: [112, 36, 50],
    ripplePrimary: [168, 60, 78],
    rippleSecondary: [222, 132, 102],
    baseAlpha: 0.9,
  },
  amber: {
    orbs: [
      [216, 174, 96],
      [176, 122, 34],
      [198, 150, 68],
      [228, 192, 122],
      [152, 104, 24],
    ],
    ringPrimary: [138, 93, 16],
    ringSecondary: [194, 142, 54],
    circleFill: [182, 134, 48],
    circleAlt: [218, 178, 102],
    circleStroke: [122, 82, 14],
    waveColors: [
      [138, 93, 16],
      [178, 128, 46],
      [212, 168, 86],
      [156, 108, 30],
    ],
    dotBase: [142, 98, 22],
    dotHighlight: [98, 64, 12],
    auroraColors: [
      [174, 122, 34],
      [218, 174, 92],
      [148, 98, 26],
      [208, 162, 78],
    ],
    nodeColor: [142, 98, 22],
    nodeHighlight: [96, 62, 10],
    ripplePrimary: [138, 93, 16],
    rippleSecondary: [198, 146, 58],
    baseAlpha: 0.9,
  },
  rose: {
    orbs: [
      [212, 152, 176],
      [161, 76, 110],
      [188, 112, 144],
      [224, 174, 194],
      [142, 62, 96],
    ],
    ringPrimary: [133, 56, 88],
    ringSecondary: [188, 118, 148],
    circleFill: [176, 102, 132],
    circleAlt: [214, 158, 182],
    circleStroke: [116, 48, 76],
    waveColors: [
      [133, 56, 88],
      [172, 96, 128],
      [208, 148, 174],
      [152, 74, 106],
    ],
    dotBase: [138, 62, 94],
    dotHighlight: [94, 34, 60],
    auroraColors: [
      [164, 78, 112],
      [212, 148, 174],
      [134, 60, 98],
      [204, 138, 166],
    ],
    nodeColor: [138, 62, 94],
    nodeHighlight: [92, 32, 58],
    ripplePrimary: [133, 56, 88],
    rippleSecondary: [192, 122, 152],
    baseAlpha: 0.9,
  },
  nord: {
    orbs: [
      [142, 174, 208],
      [88, 124, 166],
      [112, 148, 186],
      [164, 190, 218],
      [72, 106, 148],
    ],
    ringPrimary: [61, 96, 138],
    ringSecondary: [114, 148, 186],
    circleFill: [104, 138, 176],
    circleAlt: [152, 180, 208],
    circleStroke: [52, 84, 122],
    waveColors: [
      [61, 96, 138],
      [98, 132, 170],
      [142, 172, 202],
      [78, 114, 154],
    ],
    dotBase: [66, 100, 140],
    dotHighlight: [38, 64, 96],
    auroraColors: [
      [78, 116, 160],
      [138, 170, 204],
      [62, 96, 138],
      [158, 186, 214],
    ],
    nodeColor: [66, 100, 140],
    nodeHighlight: [34, 60, 92],
    ripplePrimary: [61, 96, 138],
    rippleSecondary: [118, 152, 190],
    baseAlpha: 0.9,
  },
  retro: {
    orbs: [
      [164, 116, 230],
      [60, 179, 165],
      [105, 41, 184],
      [188, 146, 240],
      [48, 152, 168],
    ],
    ringPrimary: [105, 41, 184],
    ringSecondary: [46, 162, 150],
    circleFill: [134, 78, 206],
    circleAlt: [74, 182, 170],
    circleStroke: [86, 34, 152],
    waveColors: [
      [105, 41, 184],
      [92, 138, 194],
      [54, 172, 160],
      [132, 74, 204],
    ],
    dotBase: [108, 52, 178],
    dotHighlight: [68, 24, 124],
    auroraColors: [
      [124, 58, 204],
      [62, 178, 166],
      [158, 86, 198],
      [172, 132, 232],
    ],
    nodeColor: [102, 48, 174],
    nodeHighlight: [42, 124, 118],
    ripplePrimary: [105, 41, 184],
    rippleSecondary: [48, 166, 154],
    baseAlpha: 0.9,
  },
};

function getPalette(theme: ResolvedTheme, scheme: ColorSchemeId): ThemePalette {
  const table = theme === 'dark' ? DARK_PALETTES : LIGHT_PALETTES;
  return table[scheme] ?? table.default;
}

function rgba(rgb: RGB, alpha: number): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${clamped.toFixed(4)})`;
}

export interface PointerState {
  nx: number; // normalized 0..1
  ny: number; // normalized 0..1
  active: boolean;
}

export interface RippleEvent {
  nx: number;
  ny: number;
  bornAt: number; // elapsed seconds
  alt: boolean;
}

interface CircleSeed {
  x: number;
  y: number;
  r: number;
  vx: number;
  vy: number;
  phase: number;
  depth: number;
  alt: boolean;
}

const CIRCLE_SEEDS: CircleSeed[] = [
  { x: 0.08, y: 0.16, r: 0.11, vx: 0.024, vy: -0.028, phase: 0.3, depth: 0.7, alt: false },
  { x: 0.23, y: 0.72, r: 0.085, vx: -0.018, vy: -0.034, phase: 1.4, depth: 0.55, alt: true },
  { x: 0.38, y: 0.34, r: 0.06, vx: 0.026, vy: -0.038, phase: 2.7, depth: 0.9, alt: false },
  { x: 0.52, y: 0.84, r: 0.125, vx: -0.016, vy: -0.024, phase: 0.9, depth: 0.45, alt: true },
  { x: 0.67, y: 0.22, r: 0.075, vx: 0.02, vy: -0.032, phase: 3.8, depth: 0.8, alt: false },
  { x: 0.82, y: 0.61, r: 0.105, vx: -0.022, vy: -0.026, phase: 5.1, depth: 0.65, alt: true },
  { x: 0.92, y: 0.28, r: 0.055, vx: -0.018, vy: -0.042, phase: 4.2, depth: 0.95, alt: false },
  { x: 0.15, y: 0.48, r: 0.045, vx: 0.03, vy: -0.04, phase: 2.1, depth: 1.0, alt: true },
  { x: 0.46, y: 0.14, r: 0.095, vx: -0.014, vy: -0.022, phase: 5.6, depth: 0.5, alt: false },
  { x: 0.74, y: 0.86, r: 0.068, vx: 0.018, vy: -0.036, phase: 1.9, depth: 0.85, alt: true },
  { x: 0.31, y: 0.58, r: 0.038, vx: 0.028, vy: -0.044, phase: 3.1, depth: 0.9, alt: false },
  { x: 0.88, y: 0.79, r: 0.05, vx: -0.024, vy: -0.034, phase: 0.6, depth: 0.75, alt: false },
];

const MESH_ORBS = [
  { bx: 0.18, by: 0.22, ax: 0.2, ay: 0.17, fx: 0.46, fy: 0.34, p: 0.0, r: 0.48 },
  { bx: 0.82, by: 0.24, ax: 0.21, ay: 0.18, fx: 0.38, fy: 0.5, p: 1.8, r: 0.44 },
  { bx: 0.62, by: 0.78, ax: 0.22, ay: 0.16, fx: 0.42, fy: 0.32, p: 3.1, r: 0.52 },
  { bx: 0.28, by: 0.76, ax: 0.19, ay: 0.2, fx: 0.52, fy: 0.4, p: 4.4, r: 0.46 },
  { bx: 0.5, by: 0.46, ax: 0.22, ay: 0.18, fx: 0.32, fy: 0.56, p: 2.3, r: 0.4 },
];

interface NodeSeed {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  phase: number;
}

const CONSTELLATION_NODES: NodeSeed[] = Array.from({ length: 34 }, (_, i) => {
  // Deterministic pseudo-random distribution so SSR/previews stay balanced
  const s1 = Math.sin(i * 12.9898 + 1.2) * 43758.5453;
  const s2 = Math.sin(i * 78.233 + 3.7) * 24634.6345;
  const s3 = Math.sin(i * 45.164 + 7.1) * 19531.1234;
  const f1 = s1 - Math.floor(s1);
  const f2 = s2 - Math.floor(s2);
  const f3 = s3 - Math.floor(s3);
  const angle = f3 * Math.PI * 2;
  const mag = 0.012 + (i % 5) * 0.004;
  return {
    x: 0.06 + f1 * 0.88,
    y: 0.06 + f2 * 0.88,
    vx: Math.cos(angle) * mag,
    vy: Math.sin(angle) * mag,
    r: 1.6 + (i % 4) * 0.55,
    phase: f3 * Math.PI * 2,
  };
});

function parallax(pointer: PointerState | undefined, strength: number): { dx: number; dy: number } {
  if (!pointer || !pointer.active) return { dx: 0, dy: 0 };
  return {
    dx: (pointer.nx - 0.5) * strength,
    dy: (pointer.ny - 0.5) * strength,
  };
}

function drawMesh(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  pointer?: PointerState
) {
  const minDim = Math.min(w, h);
  const maxDim = Math.max(w, h);
  const baseRadius = maxDim * 0.52 + minDim * 0.12;
  const p = parallax(pointer, Math.min(w, h) * 0.08);

  for (let i = 0; i < MESH_ORBS.length; i++) {
    const orb = MESH_ORBS[i];
    const depth = (i % 2 === 0 ? 1 : -0.7);
    const x = (orb.bx + Math.sin(t * orb.fx + orb.p) * orb.ax) * w + p.dx * depth;
    const y = (orb.by + Math.cos(t * orb.fy + orb.p * 0.8) * orb.ay) * h + p.dy * depth;
    const pulse = 1 + Math.sin(t * 0.65 + orb.p) * 0.16;
    const radius = baseRadius * orb.r * pulse;
    const color = palette.orbs[i % palette.orbs.length];
    const peak = (i === 3 ? 0.38 : i === 0 ? 0.44 : 0.34) * gain;

    const grad = ctx.createRadialGradient(x, y, 0, x, y, radius);
    grad.addColorStop(0, rgba(color, peak));
    grad.addColorStop(0.45, rgba(color, peak * 0.5));
    grad.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
  }
}

function drawAurora(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
) {
  const bands = compact ? 3 : 4;
  const p = parallax(pointer, h * 0.06);
  const step = Math.max(12, Math.floor(w / (compact ? 18 : 38)));

  for (let b = 0; b < bands; b++) {
    const ratio = b / Math.max(1, bands - 1);
    const color = palette.auroraColors[b % palette.auroraColors.length];
    const baseY = h * (0.2 + ratio * 0.54) + p.dy * (0.6 + ratio * 0.6);
    const thickness = h * (compact ? 0.34 : 0.28 + (b % 2) * 0.1);
    const slope = (b % 2 === 0 ? -1 : 1) * h * 0.12;
    const speed = 0.55 + b * 0.14;
    const phase = b * 1.9;

    const topPts: Array<[number, number]> = [];
    const botPts: Array<[number, number]> = [];

    for (let x = -step; x <= w + step; x += step) {
      const u = x / w;
      const sway =
        Math.sin(u * Math.PI * 2.1 + t * speed + phase) * h * 0.09 +
        Math.cos(u * Math.PI * 1.15 - t * speed * 0.72 + phase) * h * 0.045;
      const ribbonWidth =
        thickness * (0.72 + 0.38 * Math.sin(u * Math.PI * 1.8 - t * 0.48 + phase));
      const cy = baseY + (u - 0.5) * slope + sway + p.dx * 0.05;
      topPts.push([x, cy - ribbonWidth * 0.5]);
      botPts.push([x, cy + ribbonWidth * 0.5]);
    }

    const grad = ctx.createLinearGradient(0, baseY - thickness * 0.8, w, baseY + thickness * 0.8);
    grad.addColorStop(0, rgba(color, 0));
    grad.addColorStop(0.25, rgba(color, (0.24 - ratio * 0.03) * gain));
    grad.addColorStop(0.55, rgba(color, (0.34 - ratio * 0.04) * gain));
    grad.addColorStop(0.8, rgba(color, (0.2 - ratio * 0.03) * gain));
    grad.addColorStop(1, rgba(color, 0));

    ctx.beginPath();
    ctx.moveTo(topPts[0][0], topPts[0][1]);
    for (let i = 1; i < topPts.length; i++) ctx.lineTo(topPts[i][0], topPts[i][1]);
    for (let i = botPts.length - 1; i >= 0; i--) ctx.lineTo(botPts[i][0], botPts[i][1]);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
  }
}

function drawRings(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
) {
  const maxR = Math.hypot(w, h) * 0.62;
  const ringCount = compact ? 5 : 8;
  const p = parallax(pointer, Math.min(w, h) * 0.06);
  const centers = [
    {
      x: w * (0.28 + Math.sin(t * 0.36) * 0.1) + p.dx,
      y: h * (0.38 + Math.cos(t * 0.29) * 0.09) + p.dy,
      color: palette.ringPrimary,
      offset: 0,
      scale: 1,
    },
    {
      x: w * (0.76 + Math.cos(t * 0.31 + 1.2) * 0.09) - p.dx * 0.7,
      y: h * (0.68 + Math.sin(t * 0.38 + 0.6) * 0.09) - p.dy * 0.7,
      color: palette.ringSecondary,
      offset: 0.42,
      scale: 0.78,
    },
  ];

  const strokeScale = compact ? 1.15 : 1;

  for (const c of centers) {
    for (let i = 0; i < ringCount; i++) {
      const progress = ((t * 0.14 + c.offset + i / ringCount) % 1 + 1) % 1;
      const radius = (0.04 + progress * 0.96) * maxR * c.scale;
      const fade = Math.sin(progress * Math.PI);
      const alpha = fade * fade * 0.34 * gain;
      if (alpha < 0.004) continue;

      ctx.beginPath();
      ctx.arc(c.x, c.y, radius, 0, Math.PI * 2);
      ctx.strokeStyle = rgba(c.color, alpha);
      ctx.lineWidth = (1 + (1 - progress) * 0.9) * strokeScale;
      ctx.stroke();

      if (i % 2 === 0) {
        const start = t * (0.45 + (i % 3) * 0.14) + i * 1.1;
        const sweep = Math.PI * (0.34 + (i % 2) * 0.18);
        ctx.beginPath();
        ctx.arc(c.x, c.y, radius, start, start + sweep);
        ctx.strokeStyle = rgba(c.color, alpha * 1.75);
        ctx.lineWidth = 1.75 * strokeScale;
        ctx.stroke();
      }
    }

    const haloR = Math.min(w, h) * 0.28 * c.scale;
    const grad = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, haloR);
    grad.addColorStop(0, rgba(c.color, 0.14 * gain));
    grad.addColorStop(1, rgba(c.color, 0));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(c.x, c.y, haloR, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawCircles(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
) {
  const minDim = Math.min(w, h);
  const count = compact ? 8 : CIRCLE_SEEDS.length;
  const p = parallax(pointer, minDim * 0.065);

  for (let i = 0; i < count; i++) {
    const s = CIRCLE_SEEDS[i];
    const rawX = s.x + t * s.vx + Math.sin(t * 0.75 + s.phase) * 0.045;
    const rawY = s.y + t * s.vy + Math.cos(t * 0.6 + s.phase) * 0.03;
    const pad = s.r * 1.5;
    const span = 1 + pad * 2;
    const nx = (((rawX + pad) % span) + span) % span - pad;
    const ny = (((rawY + pad) % span) + span) % span - pad;

    const x = nx * w + p.dx * s.depth;
    const y = ny * h + p.dy * s.depth;
    const breathe = 1 + Math.sin(t * 0.95 + s.phase * 1.3) * 0.1;
    const radius = s.r * minDim * (compact ? 1.55 : 1.15) * breathe;
    const color = s.alt ? palette.circleAlt : palette.circleFill;
    const fillAlpha = (0.1 + s.depth * 0.1) * gain;

    const grad = ctx.createRadialGradient(
      x - radius * 0.26,
      y - radius * 0.28,
      radius * 0.08,
      x,
      y,
      radius
    );
    grad.addColorStop(0, rgba(palette.circleStroke, fillAlpha * 1.25));
    grad.addColorStop(0.65, rgba(color, fillAlpha * 0.72));
    grad.addColorStop(1, rgba(color, 0.015 * gain));

    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.strokeStyle = rgba(palette.circleStroke, (0.09 + s.depth * 0.11) * gain);
    ctx.lineWidth = compact ? 1 : 1.15;
    ctx.stroke();
  }
}

function drawWaves(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
) {
  const layers = compact ? 4 : 5;
  const step = Math.max(8, Math.floor(w / (compact ? 26 : 56)));
  const p = parallax(pointer, h * 0.045);

  for (let l = 0; l < layers; l++) {
    const ratio = l / Math.max(1, layers - 1);
    const baseY = h * (0.28 + ratio * 0.56) + p.dy * (0.4 + ratio * 0.8);
    const amp = h * (0.055 + (1 - ratio) * 0.032);
    const freq = (Math.PI * 2) / w * (1.2 + l * 0.28);
    const speed = 0.62 + l * 0.16;
    const phase = l * 1.35 + p.dx * 0.008;
    const color = palette.waveColors[l % palette.waveColors.length];

    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let x = 0; x <= w + step; x += step) {
      const clampedX = Math.min(x, w);
      const y =
        baseY +
        Math.sin(clampedX * freq + t * speed + phase) * amp +
        Math.cos(clampedX * freq * 0.55 - t * speed * 0.72 + phase * 1.4) * (amp * 0.45);
      ctx.lineTo(clampedX, y);
    }
    ctx.lineTo(w, h);
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, baseY - amp, 0, h);
    grad.addColorStop(0, rgba(color, (0.16 + ratio * 0.07) * gain));
    grad.addColorStop(0.55, rgba(color, (0.07 + ratio * 0.03) * gain));
    grad.addColorStop(1, rgba(color, 0.01 * gain));
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    for (let x = 0; x <= w + step; x += step) {
      const clampedX = Math.min(x, w);
      const y =
        baseY +
        Math.sin(clampedX * freq + t * speed + phase) * amp +
        Math.cos(clampedX * freq * 0.55 - t * speed * 0.72 + phase * 1.4) * (amp * 0.45);
      if (x === 0) ctx.moveTo(clampedX, y);
      else ctx.lineTo(clampedX, y);
    }
    ctx.strokeStyle = rgba(color, (0.26 + (1 - ratio) * 0.09) * gain);
    ctx.lineWidth = compact ? 1.1 : 1.25;
    ctx.stroke();
  }
}

function drawGrid(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
) {
  const spacing = compact ? 18 : 44;
  const cols = Math.ceil(w / spacing) + 1;
  const rows = Math.ceil(h / spacing) + 1;
  const ox = (w - (cols - 1) * spacing) * 0.5;
  const oy = (h - (rows - 1) * spacing) * 0.5;

  const p1x = w * (0.25 + Math.sin(t * 0.52) * 0.25);
  const p1y = h * (0.35 + Math.cos(t * 0.42) * 0.25);
  const p2x = w * (0.75 + Math.cos(t * 0.46 + 1.5) * 0.24);
  const p2y = h * (0.68 + Math.sin(t * 0.56 + 0.7) * 0.24);
  const diag = Math.hypot(w, h);
  const waveBand = diag * 0.28;
  const ptrActive = Boolean(pointer?.active && !compact);
  const ptrX = (pointer?.nx ?? 0.5) * w;
  const ptrY = (pointer?.ny ?? 0.5) * h;
  const ptrBand = Math.min(w, h) * 0.24;

  ctx.strokeStyle = rgba(palette.dotBase, 0.06 * gain);
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let c = 0; c < cols; c++) {
    const x = ox + c * spacing;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
  }
  for (let r = 0; r < rows; r++) {
    const y = oy + r * spacing;
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
  }
  ctx.stroke();

  for (let r = 0; r < rows; r++) {
    const y = oy + r * spacing;
    for (let c = 0; c < cols; c++) {
      const x = ox + c * spacing;
      const d1 = Math.hypot(x - p1x, y - p1y);
      const d2 = Math.hypot(x - p2x, y - p2y);
      const w1 = Math.max(0, 1 - d1 / waveBand);
      const w2 = Math.max(0, 1 - d2 / (waveBand * 0.85));
      const ptrBoost = ptrActive ? Math.max(0, 1 - Math.hypot(x - ptrX, y - ptrY) / ptrBand) : 0;
      const rawWave =
        0.5 +
        0.5 * Math.sin(d1 * 0.024 - t * 2.3) * w1 +
        0.5 * Math.sin(d2 * 0.028 - t * 1.9) * w2;
      const wave = Math.max(0, Math.min(1, rawWave));
      const boost = Math.min(1, w1 * 0.85 + w2 * 0.72 + ptrBoost * 0.9);
      const radius =
        (compact ? 1.1 : 1.55) + boost * (compact ? 1.1 : 1.85) * Math.max(wave, ptrBoost);
      const alpha = (0.14 + boost * 0.44 * Math.max(wave, ptrBoost * 0.95)) * gain;

      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fillStyle = rgba(boost > 0.32 ? palette.dotHighlight : palette.dotBase, alpha);
      ctx.fill();
    }
  }
}

function drawConstellation(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
) {
  const count = compact ? 15 : CONSTELLATION_NODES.length;
  const linkDist = compact ? Math.max(w, h) * 0.32 : Math.min(w, h) * 0.24;
  const ptrActive = Boolean(pointer?.active && !compact);
  const ptrX = (pointer?.nx ?? 0.5) * w;
  const ptrY = (pointer?.ny ?? 0.5) * h;

  const pts: Array<{ x: number; y: number; r: number; pulse: number }> = [];
  for (let i = 0; i < count; i++) {
    const n = CONSTELLATION_NODES[i];
    const rx = (((n.x + t * n.vx) % 1) + 1) % 1;
    const ry = (((n.y + t * n.vy) % 1) + 1) % 1;
    // Soft wrap buffer avoids hard pop across edges
    const x = (0.04 + rx * 0.92) * w + Math.sin(t * 0.45 + n.phase) * (compact ? 6 : 16);
    const y = (0.04 + ry * 0.92) * h + Math.cos(t * 0.38 + n.phase) * (compact ? 5 : 14);
    const pulse = 0.72 + 0.28 * Math.sin(t * 1.15 + n.phase);
    pts.push({ x, y, r: n.r * (compact ? 0.9 : 1.05), pulse });
  }

  // Connecting threads
  ctx.lineWidth = compact ? 0.85 : 1;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    for (let j = i + 1; j < pts.length; j++) {
      const b = pts[j];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d > linkDist) continue;
      const ratio = 1 - d / linkDist;
      ctx.strokeStyle = rgba(palette.nodeColor, ratio * ratio * 0.32 * gain);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }

    if (ptrActive) {
      const dp = Math.hypot(a.x - ptrX, a.y - ptrY);
      if (dp < linkDist * 1.18) {
        const ratio = 1 - dp / (linkDist * 1.18);
        ctx.strokeStyle = rgba(palette.nodeHighlight, ratio * 0.42 * gain);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(ptrX, ptrY);
        ctx.stroke();
      }
    }
  }

  // Soft glowing stars / nodes
  for (const pt of pts) {
    const nearPtr = ptrActive ? Math.max(0, 1 - Math.hypot(pt.x - ptrX, pt.y - ptrY) / linkDist) : 0;
    const glowR = pt.r * (4.2 + nearPtr * 2);
    const grad = ctx.createRadialGradient(pt.x, pt.y, 0, pt.x, pt.y, glowR);
    grad.addColorStop(0, rgba(palette.nodeHighlight, (0.38 + nearPtr * 0.25) * pt.pulse * gain));
    grad.addColorStop(1, rgba(palette.nodeColor, 0));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, glowR, 0, Math.PI * 2);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(pt.x, pt.y, pt.r * (0.9 + nearPtr * 0.35), 0, Math.PI * 2);
    ctx.fillStyle = rgba(nearPtr > 0.25 ? palette.nodeHighlight : palette.nodeColor, (0.68 + nearPtr * 0.28) * gain);
    ctx.fill();
  }
}

function drawRipples(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  ripples?: RippleEvent[]
) {
  const maxR = Math.hypot(w, h) * (compact ? 0.42 : 0.34);

  // Ambient calm drops occurring naturally across the canvas
  const ambientCount = compact ? 3 : 4;
  for (let i = 0; i < ambientCount; i++) {
    const period = 4.2 + i * 0.65;
    const cycle = t / period + i * 0.37;
    const idx = Math.floor(cycle);
    const progress = cycle - idx;

    const sx = Math.sin(idx * 12.9898 + i * 4.1) * 43758.5453;
    const sy = Math.sin(idx * 78.233 + i * 9.7) * 24634.6345;
    const cx = (0.14 + (sx - Math.floor(sx)) * 0.72) * w;
    const cy = (0.14 + (sy - Math.floor(sy)) * 0.72) * h;
    const color = i % 2 === 0 ? palette.ripplePrimary : palette.rippleSecondary;

    for (let ring = 0; ring < 3; ring++) {
      const rp = progress - ring * 0.14;
      if (rp <= 0 || rp >= 1) continue;
      const eased = 1 - Math.pow(1 - rp, 2.2);
      const radius = eased * maxR;
      const fade = Math.sin(rp * Math.PI) * (1 - rp * 0.65);
      const alpha = fade * (ring === 0 ? 0.38 : ring === 1 ? 0.24 : 0.14) * gain;
      if (alpha < 0.005) continue;

      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.strokeStyle = rgba(color, alpha);
      ctx.lineWidth = (ring === 0 ? 1.6 : 1.1) * (compact ? 0.95 : 1);
      ctx.stroke();
    }
  }

  // Interactive user-triggered ripples (clicks / gentle pointer sweeps)
  if (!compact && ripples && ripples.length > 0) {
    const life = 3.2;
    for (const r of ripples) {
      const rp = (t - r.bornAt) / life;
      if (rp < 0 || rp >= 1) continue;
      const cx = r.nx * w;
      const cy = r.ny * h;
      const color = r.alt ? palette.rippleSecondary : palette.ripplePrimary;
      for (let ring = 0; ring < 2; ring++) {
        const sub = rp - ring * 0.18;
        if (sub <= 0 || sub >= 1) continue;
        const eased = 1 - Math.pow(1 - sub, 2.4);
        const radius = eased * maxR * 0.92;
        const fade = (1 - sub) * (1 - sub);
        ctx.beginPath();
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.strokeStyle = rgba(color, fade * (ring === 0 ? 0.52 : 0.28) * gain);
        ctx.lineWidth = ring === 0 ? 1.8 : 1.1;
        ctx.stroke();
      }
    }
  }
}

export function drawBackgroundFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  elapsedSeconds: number,
  options: {
    style: BackgroundAnimationStyle;
    theme: ResolvedTheme;
    colorScheme?: ColorSchemeId;
    intensity: AnimationIntensity;
    compact?: boolean;
    pointer?: PointerState;
    ripples?: RippleEvent[];
  }
): void {
  ctx.clearRect(0, 0, width, height);
  if (options.style === 'none' || width <= 0 || height <= 0) return;

  const palette = getPalette(options.theme, options.colorScheme ?? 'default');
  const gain = getIntensityMultiplier(options.intensity) * palette.baseAlpha;
  const compact = Boolean(options.compact);

  switch (options.style) {
    case 'mesh':
      drawMesh(ctx, width, height, elapsedSeconds, palette, gain, options.pointer);
      break;
    case 'aurora':
      drawAurora(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
      break;
    case 'rings':
      drawRings(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
      break;
    case 'circles':
      drawCircles(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
      break;
    case 'waves':
      drawWaves(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
      break;
    case 'grid':
      drawGrid(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
      break;
    case 'constellation':
      drawConstellation(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
      break;
    case 'ripples':
      drawRipples(ctx, width, height, elapsedSeconds, palette, gain, compact, options.ripples);
      break;
  }
}

interface BackgroundAnimationProps {
  theme: ResolvedTheme;
  colorScheme: ColorSchemeId;
  animation: BackgroundAnimationStyle;
  intensity: AnimationIntensity;
  speed: AnimationSpeed;
  interactive: boolean;
}

/**
 * Full-viewport ambient background animation rendered on a single DPR-capped
 * canvas behind the frosted-glass workspace. Pauses when the tab is hidden,
 * adapts to the active color scheme, and optionally reacts to pointer movement.
 */
export function BackgroundAnimation({
  theme,
  colorScheme,
  animation,
  intensity,
  speed,
  interactive,
}: BackgroundAnimationProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const elapsedRef = useRef(2.4);
  const ripplesRef = useRef<RippleEvent[]>([]);
  const targetPtrRef = useRef({ nx: 0.5, ny: 0.5, active: false });
  const smoothPtrRef = useRef<PointerState>({ nx: 0.5, ny: 0.5, active: false });
  const settingsRef = useRef({
    theme,
    colorScheme,
    animation,
    intensity,
    speed,
    interactive,
  });
  const redrawRef = useRef<(() => void) | null>(null);

  settingsRef.current = {
    theme,
    colorScheme,
    animation,
    intensity,
    speed,
    interactive,
  };

  useEffect(() => {
    if (!interactive) {
      targetPtrRef.current.active = false;
      smoothPtrRef.current.active = false;
    }
    redrawRef.current?.();
  }, [theme, colorScheme, animation, intensity, speed, interactive]);

  useEffect(() => {
    if (animation === 'none') {
      redrawRef.current = null;
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas || typeof window === 'undefined') return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let hidden = document.hidden;
    let raf: number | null = null;
    let width = 0;
    let height = 0;
    let lastTs = 0;
    let lastMoveRippleAt = -1;
    let rippleFlip = false;

    const pushRipple = (clientX: number, clientY: number) => {
      if (width <= 0 || height <= 0) return;
      ripplesRef.current.push({
        nx: clientX / width,
        ny: clientY / height,
        bornAt: elapsedRef.current,
        alt: rippleFlip,
      });
      rippleFlip = !rippleFlip;
      if (ripplesRef.current.length > 10) ripplesRef.current.shift();
    };

    const drawCurrent = () => {
      const cfg = settingsRef.current;
      if (cfg.animation === 'none' || width <= 0 || height <= 0) return;
      drawBackgroundFrame(ctx, width, height, elapsedRef.current, {
        style: cfg.animation,
        theme: cfg.theme,
        colorScheme: cfg.colorScheme,
        intensity: cfg.intensity,
        pointer: cfg.interactive ? smoothPtrRef.current : undefined,
        ripples: ripplesRef.current,
      });
    };

    redrawRef.current = drawCurrent;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawCurrent();
    };

    const stopLoop = () => {
      if (raf !== null) {
        window.cancelAnimationFrame(raf);
        raf = null;
      }
      lastTs = 0;
    };

    const tick = (ts: number) => {
      raf = null;
      if (hidden) return;
      const cfg = settingsRef.current;
      if (cfg.animation === 'none') return;
      if (lastTs === 0) lastTs = ts;
      const dt = Math.min(0.08, Math.max(0, (ts - lastTs) / 1000));
      lastTs = ts;
      elapsedRef.current += dt * getSpeedMultiplier(cfg.speed);

      const targetPtr = targetPtrRef.current;
      const smoothPtr = smoothPtrRef.current;
      if (cfg.interactive && targetPtr.active) {
        smoothPtr.nx += (targetPtr.nx - smoothPtr.nx) * 0.08;
        smoothPtr.ny += (targetPtr.ny - smoothPtr.ny) * 0.08;
        smoothPtr.active = true;
      } else {
        smoothPtr.active = false;
      }

      // Prune expired ripples
      const ripples = ripplesRef.current;
      while (ripples.length > 0 && elapsedRef.current - ripples[0].bornAt > 3.5) {
        ripples.shift();
      }

      drawCurrent();
      raf = window.requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (hidden || raf !== null) return;
      lastTs = 0;
      raf = window.requestAnimationFrame(tick);
    };

    const onVisibility = () => {
      hidden = document.hidden;
      if (hidden) stopLoop();
      else startLoop();
    };

    const onPointerMove = (e: PointerEvent) => {
      const cfg = settingsRef.current;
      if (!cfg.interactive || e.pointerType === 'touch' || width <= 0 || height <= 0) return;
      targetPtrRef.current.nx = Math.min(1, Math.max(0, e.clientX / width));
      targetPtrRef.current.ny = Math.min(1, Math.max(0, e.clientY / height));
      targetPtrRef.current.active = true;

      if (cfg.animation === 'ripples' && elapsedRef.current - lastMoveRippleAt > 0.65) {
        lastMoveRippleAt = elapsedRef.current;
        pushRipple(e.clientX, e.clientY);
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      const cfg = settingsRef.current;
      if (!cfg.interactive || cfg.animation !== 'ripples') return;
      pushRipple(e.clientX, e.clientY);
    };

    const onPointerLeave = () => {
      targetPtrRef.current.active = false;
    };

    resize();
    startLoop();

    window.addEventListener('resize', resize, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    document.addEventListener('pointerleave', onPointerLeave);

    return () => {
      redrawRef.current = null;
      stopLoop();
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('pointerleave', onPointerLeave);
    };
  }, [animation]);

  if (animation === 'none') return null;

  return (
    <canvas
      ref={canvasRef}
      data-testid="background-animation"
      data-style={animation}
      data-scheme={colorScheme}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 h-full w-full"
    />
  );
}
