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
  patina: {
    orbs: [
      [45, 140, 130],
      [201, 120, 72],
      [32, 92, 86],
      [229, 155, 109],
      [88, 186, 174],
    ],
    ringPrimary: [92, 196, 184],
    ringSecondary: [229, 155, 109],
    circleFill: [45, 140, 130],
    circleAlt: [201, 120, 72],
    circleStroke: [232, 246, 244],
    waveColors: [
      [45, 140, 130],
      [88, 186, 174],
      [201, 120, 72],
      [229, 155, 109],
    ],
    dotBase: [92, 186, 174],
    dotHighlight: [240, 184, 142],
    auroraColors: [
      [45, 140, 130],
      [201, 120, 72],
      [88, 186, 174],
      [229, 155, 109],
    ],
    nodeColor: [116, 206, 194],
    nodeHighlight: [242, 192, 152],
    ripplePrimary: [92, 196, 184],
    rippleSecondary: [229, 155, 109],
    baseAlpha: 1,
  },
  saffron: {
    orbs: [
      [217, 146, 43],
      [200, 94, 118],
      [78, 72, 138],
      [240, 181, 88],
      [226, 128, 152],
    ],
    ringPrimary: [240, 181, 88],
    ringSecondary: [200, 94, 118],
    circleFill: [217, 146, 43],
    circleAlt: [200, 94, 118],
    circleStroke: [252, 240, 224],
    waveColors: [
      [217, 146, 43],
      [200, 94, 118],
      [104, 96, 168],
      [240, 181, 88],
    ],
    dotBase: [217, 146, 43],
    dotHighlight: [246, 206, 148],
    auroraColors: [
      [217, 146, 43],
      [200, 94, 118],
      [98, 90, 168],
      [240, 181, 88],
    ],
    nodeColor: [232, 174, 118],
    nodeHighlight: [252, 212, 164],
    ripplePrimary: [240, 181, 88],
    rippleSecondary: [226, 128, 152],
    baseAlpha: 1,
  },
  moss: {
    orbs: [
      [95, 138, 98],
      [192, 110, 77],
      [142, 152, 112],
      [224, 150, 118],
      [74, 108, 76],
    ],
    ringPrimary: [143, 192, 144],
    ringSecondary: [224, 150, 118],
    circleFill: [95, 138, 98],
    circleAlt: [192, 110, 77],
    circleStroke: [240, 244, 232],
    waveColors: [
      [95, 138, 98],
      [143, 192, 144],
      [192, 110, 77],
      [224, 150, 118],
    ],
    dotBase: [143, 182, 144],
    dotHighlight: [236, 178, 148],
    auroraColors: [
      [95, 138, 98],
      [192, 110, 77],
      [143, 192, 144],
      [224, 150, 118],
    ],
    nodeColor: [162, 198, 158],
    nodeHighlight: [242, 188, 160],
    ripplePrimary: [143, 192, 144],
    rippleSecondary: [224, 150, 118],
    baseAlpha: 1,
  },
  cobalt: {
    orbs: [
      [47, 104, 196],
      [223, 177, 91],
      [34, 68, 136],
      [114, 164, 240],
      [240, 201, 117],
    ],
    ringPrimary: [114, 164, 240],
    ringSecondary: [240, 201, 117],
    circleFill: [47, 104, 196],
    circleAlt: [223, 177, 91],
    circleStroke: [236, 244, 255],
    waveColors: [
      [47, 104, 196],
      [114, 164, 240],
      [223, 177, 91],
      [240, 201, 117],
    ],
    dotBase: [114, 164, 240],
    dotHighlight: [246, 214, 142],
    auroraColors: [
      [47, 104, 196],
      [223, 177, 91],
      [114, 164, 240],
      [240, 201, 117],
    ],
    nodeColor: [132, 176, 242],
    nodeHighlight: [248, 222, 156],
    ripplePrimary: [114, 164, 240],
    rippleSecondary: [240, 201, 117],
    baseAlpha: 1,
  },
  jade: {
    orbs: [
      [45, 155, 131],
      [224, 123, 110],
      [28, 98, 86],
      [95, 212, 184],
      [242, 157, 145],
    ],
    ringPrimary: [95, 212, 184],
    ringSecondary: [242, 157, 145],
    circleFill: [45, 155, 131],
    circleAlt: [224, 123, 110],
    circleStroke: [234, 248, 246],
    waveColors: [
      [45, 155, 131],
      [95, 212, 184],
      [224, 123, 110],
      [242, 157, 145],
    ],
    dotBase: [95, 198, 176],
    dotHighlight: [248, 184, 172],
    auroraColors: [
      [45, 155, 131],
      [224, 123, 110],
      [95, 212, 184],
      [242, 157, 145],
    ],
    nodeColor: [118, 216, 194],
    nodeHighlight: [250, 192, 180],
    ripplePrimary: [95, 212, 184],
    rippleSecondary: [242, 157, 145],
    baseAlpha: 1,
  },
  opal: {
    orbs: [
      [40, 184, 213],
      [133, 87, 214],
      [242, 168, 141],
      [108, 224, 245],
      [179, 146, 240],
    ],
    ringPrimary: [108, 224, 245],
    ringSecondary: [179, 146, 240],
    circleFill: [40, 184, 213],
    circleAlt: [133, 87, 214],
    circleStroke: [242, 206, 192],
    waveColors: [
      [40, 184, 213],
      [133, 87, 214],
      [242, 168, 141],
      [108, 224, 245],
    ],
    dotBase: [132, 168, 232],
    dotHighlight: [248, 196, 174],
    auroraColors: [
      [40, 184, 213],
      [133, 87, 214],
      [242, 168, 141],
      [108, 224, 245],
    ],
    nodeColor: [142, 214, 242],
    nodeHighlight: [248, 196, 174],
    ripplePrimary: [108, 224, 245],
    rippleSecondary: [242, 168, 141],
    baseAlpha: 1,
  },
  solar: {
    orbs: [
      [194, 60, 88],
      [224, 116, 56],
      [242, 202, 107],
      [242, 121, 144],
      [240, 151, 92],
    ],
    ringPrimary: [240, 151, 92],
    ringSecondary: [242, 121, 144],
    circleFill: [194, 60, 88],
    circleAlt: [224, 116, 56],
    circleStroke: [252, 224, 156],
    waveColors: [
      [194, 60, 88],
      [224, 116, 56],
      [242, 202, 107],
      [242, 121, 144],
    ],
    dotBase: [228, 132, 108],
    dotHighlight: [250, 218, 132],
    auroraColors: [
      [194, 60, 88],
      [224, 116, 56],
      [242, 202, 107],
      [242, 121, 144],
    ],
    nodeColor: [242, 164, 122],
    nodeHighlight: [252, 224, 148],
    ripplePrimary: [242, 202, 107],
    rippleSecondary: [242, 121, 144],
    baseAlpha: 1,
  },
  boreal: {
    orbs: [
      [62, 140, 199],
      [46, 184, 138],
      [180, 158, 240],
      [116, 184, 236],
      [95, 217, 176],
    ],
    ringPrimary: [95, 217, 176],
    ringSecondary: [180, 158, 240],
    circleFill: [62, 140, 199],
    circleAlt: [46, 184, 138],
    circleStroke: [214, 204, 248],
    waveColors: [
      [62, 140, 199],
      [46, 184, 138],
      [180, 158, 240],
      [116, 184, 236],
    ],
    dotBase: [116, 184, 236],
    dotHighlight: [198, 184, 248],
    auroraColors: [
      [62, 140, 199],
      [46, 184, 138],
      [180, 158, 240],
      [95, 217, 176],
    ],
    nodeColor: [118, 212, 198],
    nodeHighlight: [206, 194, 250],
    ripplePrimary: [95, 217, 176],
    rippleSecondary: [180, 158, 240],
    baseAlpha: 1,
  },
  synthwave: {
    orbs: [
      [217, 62, 154],
      [41, 199, 230],
      [245, 184, 65],
      [247, 104, 186],
      [82, 220, 245],
    ],
    ringPrimary: [82, 220, 245],
    ringSecondary: [247, 104, 186],
    circleFill: [217, 62, 154],
    circleAlt: [41, 199, 230],
    circleStroke: [245, 201, 98],
    waveColors: [
      [217, 62, 154],
      [41, 199, 230],
      [245, 184, 65],
      [176, 86, 236],
    ],
    dotBase: [217, 108, 204],
    dotHighlight: [245, 208, 108],
    auroraColors: [
      [217, 62, 154],
      [41, 199, 230],
      [245, 184, 65],
      [168, 76, 234],
    ],
    nodeColor: [118, 220, 242],
    nodeHighlight: [248, 212, 118],
    ripplePrimary: [247, 104, 186],
    rippleSecondary: [82, 220, 245],
    baseAlpha: 1,
  },
  botanical: {
    orbs: [
      [110, 168, 79],
      [217, 132, 155],
      [239, 224, 198],
      [152, 212, 116],
      [232, 164, 183],
    ],
    ringPrimary: [152, 212, 116],
    ringSecondary: [232, 164, 183],
    circleFill: [110, 168, 79],
    circleAlt: [217, 132, 155],
    circleStroke: [239, 224, 198],
    waveColors: [
      [110, 168, 79],
      [217, 132, 155],
      [239, 224, 198],
      [152, 212, 116],
    ],
    dotBase: [152, 198, 128],
    dotHighlight: [242, 228, 202],
    auroraColors: [
      [110, 168, 79],
      [217, 132, 155],
      [239, 224, 198],
      [152, 212, 116],
    ],
    nodeColor: [168, 214, 138],
    nodeHighlight: [244, 224, 212],
    ripplePrimary: [152, 212, 116],
    rippleSecondary: [232, 164, 183],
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
  patina: {
    orbs: [
      [45, 140, 130],
      [201, 120, 72],
      [31, 112, 104],
      [184, 100, 53],
      [96, 174, 164],
    ],
    ringPrimary: [31, 112, 104],
    ringSecondary: [184, 100, 53],
    circleFill: [45, 140, 130],
    circleAlt: [201, 120, 72],
    circleStroke: [26, 78, 72],
    waveColors: [
      [31, 112, 104],
      [184, 100, 53],
      [68, 156, 146],
      [148, 86, 52],
    ],
    dotBase: [31, 112, 104],
    dotHighlight: [184, 100, 53],
    auroraColors: [
      [45, 140, 130],
      [201, 120, 72],
      [82, 168, 158],
      [184, 100, 53],
    ],
    nodeColor: [31, 112, 104],
    nodeHighlight: [184, 100, 53],
    ripplePrimary: [31, 112, 104],
    rippleSecondary: [184, 100, 53],
    baseAlpha: 0.9,
  },
  saffron: {
    orbs: [
      [217, 146, 43],
      [200, 94, 118],
      [181, 116, 20],
      [168, 71, 93],
      [112, 104, 168],
    ],
    ringPrimary: [181, 116, 20],
    ringSecondary: [168, 71, 93],
    circleFill: [217, 146, 43],
    circleAlt: [200, 94, 118],
    circleStroke: [122, 74, 18],
    waveColors: [
      [181, 116, 20],
      [168, 71, 93],
      [96, 88, 152],
      [217, 146, 43],
    ],
    dotBase: [181, 116, 20],
    dotHighlight: [168, 71, 93],
    auroraColors: [
      [217, 146, 43],
      [200, 94, 118],
      [108, 100, 164],
      [181, 116, 20],
    ],
    nodeColor: [181, 116, 20],
    nodeHighlight: [168, 71, 93],
    ripplePrimary: [181, 116, 20],
    rippleSecondary: [168, 71, 93],
    baseAlpha: 0.9,
  },
  moss: {
    orbs: [
      [95, 138, 98],
      [192, 110, 77],
      [70, 110, 73],
      [166, 87, 58],
      [148, 140, 108],
    ],
    ringPrimary: [70, 110, 73],
    ringSecondary: [166, 87, 58],
    circleFill: [95, 138, 98],
    circleAlt: [192, 110, 77],
    circleStroke: [58, 86, 58],
    waveColors: [
      [70, 110, 73],
      [166, 87, 58],
      [118, 148, 112],
      [192, 110, 77],
    ],
    dotBase: [70, 110, 73],
    dotHighlight: [166, 87, 58],
    auroraColors: [
      [95, 138, 98],
      [192, 110, 77],
      [134, 152, 114],
      [166, 87, 58],
    ],
    nodeColor: [70, 110, 73],
    nodeHighlight: [166, 87, 58],
    ripplePrimary: [70, 110, 73],
    rippleSecondary: [166, 87, 58],
    baseAlpha: 0.9,
  },
  cobalt: {
    orbs: [
      [47, 104, 196],
      [223, 177, 91],
      [35, 82, 163],
      [189, 140, 46],
      [98, 138, 208],
    ],
    ringPrimary: [35, 82, 163],
    ringSecondary: [189, 140, 46],
    circleFill: [47, 104, 196],
    circleAlt: [223, 177, 91],
    circleStroke: [26, 62, 128],
    waveColors: [
      [35, 82, 163],
      [189, 140, 46],
      [82, 128, 204],
      [212, 162, 68],
    ],
    dotBase: [35, 82, 163],
    dotHighlight: [189, 140, 46],
    auroraColors: [
      [47, 104, 196],
      [223, 177, 91],
      [88, 132, 204],
      [189, 140, 46],
    ],
    nodeColor: [35, 82, 163],
    nodeHighlight: [189, 140, 46],
    ripplePrimary: [35, 82, 163],
    rippleSecondary: [189, 140, 46],
    baseAlpha: 0.9,
  },
  jade: {
    orbs: [
      [45, 155, 131],
      [224, 123, 110],
      [29, 125, 104],
      [194, 93, 80],
      [98, 184, 166],
    ],
    ringPrimary: [29, 125, 104],
    ringSecondary: [194, 93, 80],
    circleFill: [45, 155, 131],
    circleAlt: [224, 123, 110],
    circleStroke: [22, 92, 78],
    waveColors: [
      [29, 125, 104],
      [194, 93, 80],
      [78, 172, 152],
      [216, 112, 98],
    ],
    dotBase: [29, 125, 104],
    dotHighlight: [194, 93, 80],
    auroraColors: [
      [45, 155, 131],
      [224, 123, 110],
      [86, 176, 156],
      [194, 93, 80],
    ],
    nodeColor: [29, 125, 104],
    nodeHighlight: [194, 93, 80],
    ripplePrimary: [29, 125, 104],
    rippleSecondary: [194, 93, 80],
    baseAlpha: 0.9,
  },
  opal: {
    orbs: [
      [40, 184, 213],
      [133, 87, 214],
      [242, 168, 141],
      [20, 140, 166],
      [107, 63, 184],
    ],
    ringPrimary: [20, 140, 166],
    ringSecondary: [107, 63, 184],
    circleFill: [20, 140, 166],
    circleAlt: [107, 63, 184],
    circleStroke: [209, 123, 92],
    waveColors: [
      [20, 140, 166],
      [107, 63, 184],
      [209, 123, 92],
      [40, 184, 213],
    ],
    dotBase: [107, 63, 184],
    dotHighlight: [209, 123, 92],
    auroraColors: [
      [40, 184, 213],
      [133, 87, 214],
      [209, 123, 92],
      [20, 140, 166],
    ],
    nodeColor: [20, 140, 166],
    nodeHighlight: [107, 63, 184],
    ripplePrimary: [20, 140, 166],
    rippleSecondary: [209, 123, 92],
    baseAlpha: 0.9,
  },
  solar: {
    orbs: [
      [194, 60, 88],
      [224, 116, 56],
      [201, 152, 36],
      [163, 41, 68],
      [196, 91, 32],
    ],
    ringPrimary: [163, 41, 68],
    ringSecondary: [196, 91, 32],
    circleFill: [194, 60, 88],
    circleAlt: [224, 116, 56],
    circleStroke: [201, 152, 36],
    waveColors: [
      [163, 41, 68],
      [196, 91, 32],
      [201, 152, 36],
      [194, 60, 88],
    ],
    dotBase: [163, 41, 68],
    dotHighlight: [201, 152, 36],
    auroraColors: [
      [194, 60, 88],
      [224, 116, 56],
      [201, 152, 36],
      [163, 41, 68],
    ],
    nodeColor: [163, 41, 68],
    nodeHighlight: [196, 91, 32],
    ripplePrimary: [163, 41, 68],
    rippleSecondary: [201, 152, 36],
    baseAlpha: 0.9,
  },
  boreal: {
    orbs: [
      [62, 140, 199],
      [46, 184, 138],
      [123, 99, 191],
      [40, 111, 166],
      [31, 143, 105],
    ],
    ringPrimary: [40, 111, 166],
    ringSecondary: [31, 143, 105],
    circleFill: [40, 111, 166],
    circleAlt: [31, 143, 105],
    circleStroke: [123, 99, 191],
    waveColors: [
      [40, 111, 166],
      [31, 143, 105],
      [123, 99, 191],
      [62, 140, 199],
    ],
    dotBase: [40, 111, 166],
    dotHighlight: [123, 99, 191],
    auroraColors: [
      [62, 140, 199],
      [46, 184, 138],
      [123, 99, 191],
      [40, 111, 166],
    ],
    nodeColor: [40, 111, 166],
    nodeHighlight: [31, 143, 105],
    ripplePrimary: [31, 143, 105],
    rippleSecondary: [123, 99, 191],
    baseAlpha: 0.9,
  },
  synthwave: {
    orbs: [
      [217, 62, 154],
      [41, 199, 230],
      [196, 134, 18],
      [176, 36, 119],
      [19, 139, 163],
    ],
    ringPrimary: [176, 36, 119],
    ringSecondary: [19, 139, 163],
    circleFill: [176, 36, 119],
    circleAlt: [19, 139, 163],
    circleStroke: [196, 134, 18],
    waveColors: [
      [176, 36, 119],
      [19, 139, 163],
      [196, 134, 18],
      [134, 62, 198],
    ],
    dotBase: [176, 36, 119],
    dotHighlight: [19, 139, 163],
    auroraColors: [
      [217, 62, 154],
      [41, 199, 230],
      [196, 134, 18],
      [176, 36, 119],
    ],
    nodeColor: [176, 36, 119],
    nodeHighlight: [19, 139, 163],
    ripplePrimary: [176, 36, 119],
    rippleSecondary: [19, 139, 163],
    baseAlpha: 0.9,
  },
  botanical: {
    orbs: [
      [110, 168, 79],
      [217, 132, 155],
      [168, 140, 94],
      [79, 130, 52],
      [179, 92, 117],
    ],
    ringPrimary: [79, 130, 52],
    ringSecondary: [179, 92, 117],
    circleFill: [79, 130, 52],
    circleAlt: [179, 92, 117],
    circleStroke: [168, 140, 94],
    waveColors: [
      [79, 130, 52],
      [179, 92, 117],
      [168, 140, 94],
      [110, 168, 79],
    ],
    dotBase: [79, 130, 52],
    dotHighlight: [179, 92, 117],
    auroraColors: [
      [110, 168, 79],
      [217, 132, 155],
      [168, 140, 94],
      [79, 130, 52],
    ],
    nodeColor: [79, 130, 52],
    nodeHighlight: [179, 92, 117],
    ripplePrimary: [79, 130, 52],
    rippleSecondary: [179, 92, 117],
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
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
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

    const grad = ctx.createLinearGradient(0, baseY - thickness * 0.8, w, baseY + thickness * 0.8);
    grad.addColorStop(0, rgba(color, 0));
    grad.addColorStop(0.25, rgba(color, (0.24 - ratio * 0.03) * gain));
    grad.addColorStop(0.55, rgba(color, (0.34 - ratio * 0.04) * gain));
    grad.addColorStop(0.8, rgba(color, (0.2 - ratio * 0.03) * gain));
    grad.addColorStop(1, rgba(color, 0));

    ctx.beginPath();
    let maxX = -step;
    for (let x = -step; x <= w + step; x += step) {
      const u = x / w;
      const sway =
        Math.sin(u * Math.PI * 2.1 + t * speed + phase) * h * 0.09 +
        Math.cos(u * Math.PI * 1.15 - t * speed * 0.72 + phase) * h * 0.045;
      const ribbonWidth =
        thickness * (0.72 + 0.38 * Math.sin(u * Math.PI * 1.8 - t * 0.48 + phase));
      const cy = baseY + (u - 0.5) * slope + sway + p.dx * 0.05;
      const topY = cy - ribbonWidth * 0.5;
      if (x === -step) ctx.moveTo(x, topY);
      else ctx.lineTo(x, topY);
      maxX = x;
    }
    for (let x = maxX; x >= -step; x -= step) {
      const u = x / w;
      const sway =
        Math.sin(u * Math.PI * 2.1 + t * speed + phase) * h * 0.09 +
        Math.cos(u * Math.PI * 1.15 - t * speed * 0.72 + phase) * h * 0.045;
      const ribbonWidth =
        thickness * (0.72 + 0.38 * Math.sin(u * Math.PI * 1.8 - t * 0.48 + phase));
      const cy = baseY + (u - 0.5) * slope + sway + p.dx * 0.05;
      ctx.lineTo(x, cy + ribbonWidth * 0.5);
    }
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

    const xs: number[] = [];
    const ys: number[] = [];
    for (let x = 0; x <= w + step; x += step) {
      const clampedX = Math.min(x, w);
      const y =
        baseY +
        Math.sin(clampedX * freq + t * speed + phase) * amp +
        Math.cos(clampedX * freq * 0.55 - t * speed * 0.72 + phase * 1.4) * (amp * 0.45);
      xs.push(clampedX);
      ys.push(y);
    }

    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let i = 0; i < xs.length; i++) ctx.lineTo(xs[i], ys[i]);
    ctx.lineTo(w, h);
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, baseY - amp, 0, h);
    grad.addColorStop(0, rgba(color, (0.16 + ratio * 0.07) * gain));
    grad.addColorStop(0.55, rgba(color, (0.07 + ratio * 0.03) * gain));
    grad.addColorStop(1, rgba(color, 0.01 * gain));
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(xs[0], ys[0]);
    for (let i = 1; i < xs.length; i++) ctx.lineTo(xs[i], ys[i]);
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

  const waveBand2 = waveBand * 0.85;
  const waveBandSq = waveBand * waveBand;
  const waveBand2Sq = waveBand2 * waveBand2;
  const ptrBandSq = ptrBand * ptrBand;

  for (let r = 0; r < rows; r++) {
    const y = oy + r * spacing;
    const dy1 = y - p1y;
    const dy2 = y - p2y;
    const dy1Sq = dy1 * dy1;
    const dy2Sq = dy2 * dy2;
    const dyp = y - ptrY;
    const dypSq = dyp * dyp;

    for (let c = 0; c < cols; c++) {
      const x = ox + c * spacing;
      const dx1 = x - p1x;
      const dx2 = x - p2x;
      const d1Sq = dx1 * dx1 + dy1Sq;
      const d2Sq = dx2 * dx2 + dy2Sq;
      const d1 = d1Sq < waveBandSq ? Math.sqrt(d1Sq) : waveBand;
      const d2 = d2Sq < waveBand2Sq ? Math.sqrt(d2Sq) : waveBand2;
      const w1 = 1 - d1 / waveBand;
      const w2 = 1 - d2 / waveBand2;
      let ptrBoost = 0;
      if (ptrActive) {
        const dxp = x - ptrX;
        const dpSq = dxp * dxp + dypSq;
        if (dpSq < ptrBandSq) ptrBoost = 1 - Math.sqrt(dpSq) / ptrBand;
      }
      const rawWave =
        0.5 +
        (w1 > 0 ? 0.5 * Math.sin(d1 * 0.024 - t * 2.3) * w1 : 0) +
        (w2 > 0 ? 0.5 * Math.sin(d2 * 0.028 - t * 1.9) * w2 : 0);
      const wave = rawWave < 0 ? 0 : rawWave > 1 ? 1 : rawWave;
      const boost = Math.min(1, w1 * 0.85 + w2 * 0.72 + ptrBoost * 0.9);
      const radius =
        (compact ? 1.1 : 1.55) + boost * (compact ? 1.1 : 1.85) * Math.max(wave, ptrBoost);
      const alpha = (0.14 + boost * 0.44 * Math.max(wave, ptrBoost * 0.95)) * gain;
      if (alpha < 0.01) continue;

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
  const linkDistSq = linkDist * linkDist;
  const ptrLinkDist = linkDist * 1.18;
  const ptrLinkDistSq = ptrLinkDist * ptrLinkDist;
  ctx.lineWidth = compact ? 0.85 : 1;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    for (let j = i + 1; j < pts.length; j++) {
      const b = pts[j];
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      const dSq = dx * dx + dy * dy;
      if (dSq > linkDistSq) continue;
      const ratio = 1 - Math.sqrt(dSq) / linkDist;
      ctx.strokeStyle = rgba(palette.nodeColor, ratio * ratio * 0.32 * gain);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }

    if (ptrActive) {
      const dxp = a.x - ptrX;
      const dyp = a.y - ptrY;
      const dpSq = dxp * dxp + dyp * dyp;
      if (dpSq < ptrLinkDistSq) {
        const ratio = 1 - Math.sqrt(dpSq) / ptrLinkDist;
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

function drawTopography(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
): void {
  const rings = compact ? 7 : 12;
  const cx = width * 0.5 + (pointer?.active ? (pointer.nx - 0.5) * width * 0.08 : 0);
  const cy = height * 0.5 + (pointer?.active ? (pointer.ny - 0.5) * height * 0.08 : 0);
  const baseRadius = Math.min(width, height) * (compact ? 0.14 : 0.085);
  const step = Math.max(width, height) * (compact ? 0.095 : 0.075);
  const segments = compact ? 42 : 76;

  ctx.save();
  for (let i = 0; i < rings; i += 1) {
    const color = palette.waveColors[i % palette.waveColors.length];
    const rBase = baseRadius + i * step;
    const phase = t * (0.28 + (i % 3) * 0.08) + i * 0.55;
    ctx.beginPath();
    for (let s = 0; s <= segments; s += 1) {
      const a = (s / segments) * Math.PI * 2;
      const wobble =
        Math.sin(a * 3 + phase) * 0.12 +
        Math.cos(a * 2 - phase * 0.7 + i * 0.4) * 0.08 +
        Math.sin(a * 5 + phase * 0.4) * 0.035;
      const r = rBase * (1 + wobble);
      const px = cx + Math.cos(a) * r * (width > height ? 1.18 : 1);
      const py = cy + Math.sin(a) * r * (height > width ? 1.18 : 0.92);
      if (s === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    const alpha = Math.max(0.05, (0.24 - i * 0.011) * gain);
    ctx.strokeStyle = rgba(color, alpha);
    ctx.lineWidth = i % 3 === 0 ? (compact ? 1.4 : 1.7) : compact ? 0.9 : 1.1;
    ctx.stroke();
  }
  ctx.restore();
}

function drawNebula(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
): void {
  const clouds = compact ? 5 : 8;
  const pxOff = pointer?.active ? (pointer.nx - 0.5) * 34 : 0;
  const pyOff = pointer?.active ? (pointer.ny - 0.5) * 26 : 0;

  ctx.save();
  for (let i = 0; i < clouds; i += 1) {
    const color = palette.orbs[i % palette.orbs.length];
    const seed = i * 1.73;
    const x =
      width * (0.2 + ((i * 0.27) % 0.7) + Math.sin(t * 0.17 + seed) * 0.12) +
      pxOff * ((i % 3) * 0.3 + 0.3);
    const y =
      height * (0.22 + ((i * 0.33) % 0.6) + Math.cos(t * 0.14 + seed * 1.3) * 0.11) +
      pyOff * ((i % 3) * 0.25 + 0.25);
    const r = Math.min(width, height) * (compact ? 0.58 : 0.42 + (i % 3) * 0.11);
    const grad = ctx.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, rgba(color, 0.24 * gain));
    grad.addColorStop(0.45, rgba(color, 0.1 * gain));
    grad.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  const stars = compact ? 18 : 54;
  for (let s = 0; s < stars; s += 1) {
    const sx = ((Math.sin(s * 127.1) * 43758.5453) % 1 + 1) % 1;
    const sy = ((Math.sin(s * 311.7) * 43758.5453) % 1 + 1) % 1;
    const twinkle = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * (1.2 + (s % 5) * 0.35) + s * 2.1));
    const color = s % 3 === 0 ? palette.dotHighlight : palette.dotBase;
    ctx.fillStyle = rgba(color, twinkle * 0.52 * gain);
    ctx.beginPath();
    ctx.arc(sx * width, sy * height, compact ? 1 : (s % 4 === 0 ? 1.8 : 1.1), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawCaustics(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
): void {
  const bands = compact ? 6 : 11;
  const pShift = pointer?.active ? (pointer.ny - 0.5) * 0.16 : 0;
  ctx.save();
  for (let b = 0; b < bands; b += 1) {
    const color = palette.auroraColors[b % palette.auroraColors.length];
    const yBase = ((b + 0.5) / bands + pShift * ((b % 2) * 0.6 - 0.3)) * height;
    const phase = t * (0.42 + (b % 4) * 0.08) + b * 0.9;
    ctx.beginPath();
    const step = compact ? 12 : 20;
    for (let x = -step; x <= width + step; x += step) {
      const nx = x / Math.max(1, width);
      const wave =
        Math.sin(nx * 5.2 + phase) * height * 0.065 +
        Math.cos(nx * 9.6 - phase * 1.15 + b) * height * 0.032 +
        Math.sin(nx * 14 + phase * 0.6) * height * 0.015;
      const y = yBase + wave;
      if (x === -step) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = rgba(color, (0.15 + (b % 3) * 0.05) * gain);
    ctx.lineWidth = compact ? 3 : 6 + (b % 3) * 3;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.strokeStyle = rgba(palette.dotHighlight, 0.08 * gain);
    ctx.lineWidth = compact ? 0.9 : 1.2;
    ctx.stroke();
  }
  ctx.restore();
}

function drawFireflies(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
): void {
  const count = compact ? 16 : 38;
  ctx.save();
  for (let i = 0; i < count; i += 1) {
    const rx = ((Math.sin(i * 93.7) * 29431.73) % 1 + 1) % 1;
    const ry = ((Math.sin(i * 217.3) * 18432.19) % 1 + 1) % 1;
    let x = ((rx + Math.sin(t * (0.2 + (i % 5) * 0.04) + i * 1.7) * 0.14) % 1 + 1) % 1 * width;
    let y = ((ry + Math.cos(t * (0.18 + (i % 4) * 0.05) + i * 2.3) * 0.12) % 1 + 1) % 1 * height;
    let boost = 0;
    if (pointer?.active) {
      const dx = x - pointer.nx * width;
      const dy = y - pointer.ny * height;
      const dist = Math.hypot(dx, dy);
      if (dist < 180) {
        boost = (1 - dist / 180) * 0.65;
        x += (dx / Math.max(1, dist)) * boost * 18;
        y += (dy / Math.max(1, dist)) * boost * 18;
      }
    }
    const pulse = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * (1.1 + (i % 6) * 0.28) + i * 1.4));
    const color = i % 3 === 0 ? palette.rippleSecondary : i % 2 === 0 ? palette.dotHighlight : palette.auroraColors[i % palette.auroraColors.length];
    const haloR = (compact ? 10 : 18 + (i % 4) * 7) * (0.85 + boost * 0.5);
    const grad = ctx.createRadialGradient(x, y, 0, x, y, haloR);
    grad.addColorStop(0, rgba(color, (0.42 + boost * 0.3) * pulse * gain));
    grad.addColorStop(0.4, rgba(color, (0.14 + boost * 0.1) * pulse * gain));
    grad.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, haloR, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = rgba(palette.dotHighlight, Math.min(1, (0.72 + boost * 0.28) * pulse * gain));
    ctx.beginPath();
    ctx.arc(x, y, compact ? 1.4 : 2.1, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawRibbons(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
): void {
  const ribbons = compact ? 3 : 5;
  const pBias = pointer?.active ? (pointer.ny - 0.5) * height * 0.12 : 0;
  ctx.save();
  for (let r = 0; r < ribbons; r += 1) {
    const c1 = palette.waveColors[r % palette.waveColors.length];
    const c2 = palette.waveColors[(r + 1) % palette.waveColors.length];
    const c3 = palette.auroraColors[(r + 2) % palette.auroraColors.length];
    const yMid = height * (0.25 + (r / Math.max(1, ribbons - 1)) * 0.5) + pBias * (r % 2 === 0 ? 1 : -0.7);
    const thickness = height * (compact ? 0.18 : 0.13 + (r % 3) * 0.03);
    const phase = t * (0.32 + r * 0.06) + r * 1.3;
    const step = compact ? 10 : 18;

    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, rgba(c1, 0.22 * gain));
    grad.addColorStop(0.5, rgba(c2, 0.2 * gain));
    grad.addColorStop(1, rgba(c3, 0.22 * gain));

    ctx.beginPath();
    for (let x = -step; x <= width + step; x += step) {
      const nx = x / Math.max(1, width);
      const yTop =
        yMid -
        thickness * 0.5 +
        Math.sin(nx * 4.2 + phase) * height * 0.09 +
        Math.cos(nx * 2.4 - phase * 0.7) * height * 0.05;
      if (x === -step) ctx.moveTo(x, yTop);
      else ctx.lineTo(x, yTop);
    }
    for (let x = width + step; x >= -step; x -= step) {
      const nx = x / Math.max(1, width);
      const yBot =
        yMid +
        thickness * 0.5 +
        Math.sin(nx * 4.2 + phase + 0.55) * height * 0.09 +
        Math.cos(nx * 2.4 - phase * 0.7 + 0.4) * height * 0.05;
      ctx.lineTo(x, yBot);
    }
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.strokeStyle = rgba(c2, 0.2 * gain);
    ctx.lineWidth = compact ? 0.8 : 1.1;
    ctx.stroke();
  }
  ctx.restore();
}

function drawIsogrid(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
): void {
  const dx = compact ? 28 : 54;
  const dy = dx * 0.577;
  const cols = Math.ceil(width / dx) + 2;
  const rows = Math.ceil(height / dy) + 2;

  ctx.save();
  const ptrActive = Boolean(pointer?.active);
  const ptrX = (pointer?.nx ?? 0.5) * width;
  const ptrY = (pointer?.ny ?? 0.5) * height;
  const ptrRadius = 170;
  const ptrRadiusSq = ptrRadius * ptrRadius;
  const halfDx = dx * 0.5;
  const nodeR = compact ? 1.2 : 1.9;

  // Pass 1: batch base lattice diamonds into a single stroke draw call
  ctx.strokeStyle = rgba(palette.waveColors[0], 0.08 * gain);
  ctx.lineWidth = 0.85;
  ctx.beginPath();
  for (let r = 0; r < rows; r += 1) {
    const offset = r % 2 === 0 ? 0 : halfDx;
    const y = r * dy - dy * 0.5;
    for (let c = 0; c < cols; c += 1) {
      const x = c * dx + offset - halfDx;
      ctx.moveTo(x, y - dy);
      ctx.lineTo(x + halfDx, y);
      ctx.lineTo(x, y + dy);
      ctx.lineTo(x - halfDx, y);
      ctx.closePath();
    }
  }
  ctx.stroke();

  // Pass 2: draw only illuminated wave/pointer highlights & nodes
  const dotPts: Array<[number, number]> = [];
  for (let r = 0; r < rows; r += 1) {
    const offset = r % 2 === 0 ? 0 : halfDx;
    const y = r * dy - dy * 0.5;
    for (let c = 0; c < cols; c += 1) {
      const x = c * dx + offset - halfDx;
      const wave = 0.5 + 0.5 * Math.sin(t * 0.9 + (c * 0.45 + r * 0.35));
      let ptrBoost = 0;
      if (ptrActive) {
        const ddx = x - ptrX;
        const ddy = y - ptrY;
        const dSq = ddx * ddx + ddy * ddy;
        if (dSq < ptrRadiusSq) ptrBoost = 1 - Math.sqrt(dSq) / ptrRadius;
      }
      if (wave > 0.72 || ptrBoost > 0.15) {
        const alpha = (0.06 + wave * 0.06 + ptrBoost * 0.24) * gain;
        const color = ptrBoost > 0.3 ? palette.dotHighlight : palette.waveColors[(r + c) % palette.waveColors.length];
        ctx.strokeStyle = rgba(color, alpha);
        ctx.lineWidth = ptrBoost > 0.3 ? 1.3 : 0.95;
        ctx.beginPath();
        ctx.moveTo(x, y - dy);
        ctx.lineTo(x + halfDx, y);
        ctx.lineTo(x, y + dy);
        ctx.lineTo(x - halfDx, y);
        ctx.closePath();
        ctx.stroke();
      }
      if (wave > 0.88 || ptrBoost > 0.45) {
        dotPts.push([x, y - dy]);
      }
    }
  }
  if (dotPts.length > 0) {
    ctx.fillStyle = rgba(palette.dotHighlight, 0.38 * gain);
    ctx.beginPath();
    for (let i = 0; i < dotPts.length; i += 1) {
      const [px, py] = dotPts[i];
      ctx.moveTo(px + nodeR, py);
      ctx.arc(px, py, nodeR, 0, Math.PI * 2);
    }
    ctx.fill();
  }
  ctx.restore();
}

function drawRaindrops(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
): void {
  const count = compact ? 14 : 30;
  ctx.save();
  for (let i = 0; i < count; i += 1) {
    const seedX = ((Math.sin(i * 67.3) * 41231.17) % 1 + 1) % 1;
    const seedY = ((Math.sin(i * 159.1) * 19283.41) % 1 + 1) % 1;
    const speed = 0.045 + (i % 5) * 0.018;
    const r = compact ? 6 + (i % 4) * 4 : 14 + (i % 5) * 11;
    let x = seedX * width + Math.sin(t * 0.45 + i * 1.9) * (compact ? 6 : 16);
    if (pointer?.active) {
      x += (pointer.nx - 0.5) * (8 + (i % 3) * 10);
    }
    const y = (((seedY + t * speed) % 1.24) - 0.12) * height;
    const color = palette.orbs[i % palette.orbs.length];

    const grad = ctx.createRadialGradient(x - r * 0.25, y - r * 0.25, r * 0.1, x, y, r);
    grad.addColorStop(0, rgba(palette.circleStroke, 0.26 * gain));
    grad.addColorStop(0.55, rgba(color, 0.16 * gain));
    grad.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = rgba(palette.circleStroke, 0.12 * gain);
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.arc(x, y, r * 0.86, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

function drawOrbits(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  t: number,
  palette: ThemePalette,
  gain: number,
  compact: boolean,
  pointer?: PointerState
): void {
  const cx = width * 0.5 + (pointer?.active ? (pointer.nx - 0.5) * width * 0.06 : 0);
  const cy = height * 0.5 + (pointer?.active ? (pointer.ny - 0.5) * height * 0.06 : 0);
  const maxR = Math.min(width, height) * (compact ? 0.58 : 0.48);
  const orbitSpecs = compact
    ? [
        { rx: 0.48, ry: 0.22, tilt: -0.35, speed: 0.55 },
        { rx: 0.72, ry: 0.3, tilt: 0.45, speed: -0.38 },
        { rx: 0.94, ry: 0.42, tilt: 0.08, speed: 0.28 },
      ]
    : [
        { rx: 0.34, ry: 0.14, tilt: -0.45, speed: 0.62 },
        { rx: 0.52, ry: 0.22, tilt: 0.38, speed: -0.42 },
        { rx: 0.72, ry: 0.3, tilt: -0.18, speed: 0.31 },
        { rx: 0.92, ry: 0.38, tilt: 0.58, speed: -0.22 },
        { rx: 1.08, ry: 0.44, tilt: 0.06, speed: 0.16 },
      ];

  ctx.save();
  ctx.translate(cx, cy);

  // Subtle central core
  const coreR = compact ? 5 : 9;
  const coreGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, coreR * 3.5);
  coreGrad.addColorStop(0, rgba(palette.dotHighlight, 0.32 * gain));
  coreGrad.addColorStop(1, rgba(palette.ringPrimary, 0));
  ctx.fillStyle = coreGrad;
  ctx.beginPath();
  ctx.arc(0, 0, coreR * 3.5, 0, Math.PI * 2);
  ctx.fill();

  for (let i = 0; i < orbitSpecs.length; i += 1) {
    const spec = orbitSpecs[i];
    const rx = maxR * spec.rx;
    const ry = maxR * spec.ry;
    const color = palette.waveColors[i % palette.waveColors.length];
    ctx.save();
    ctx.rotate(spec.tilt + Math.sin(t * 0.12 + i) * 0.06);
    ctx.strokeStyle = rgba(color, (0.18 + (i % 2) * 0.07) * gain);
    ctx.lineWidth = compact ? 0.9 : 1.2;
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();

    const angle = t * spec.speed + i * 1.65;
    const nx = Math.cos(angle) * rx;
    const ny = Math.sin(angle) * ry;
    const nodeGlow = ctx.createRadialGradient(nx, ny, 0, nx, ny, compact ? 7 : 13);
    nodeGlow.addColorStop(0, rgba(palette.dotHighlight, 0.52 * gain));
    nodeGlow.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = nodeGlow;
    ctx.beginPath();
    ctx.arc(nx, ny, compact ? 7 : 13, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = rgba(palette.dotHighlight, 0.85 * gain);
    ctx.beginPath();
    ctx.arc(nx, ny, compact ? 1.8 : 2.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  ctx.restore();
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
    case 'topography':
      drawTopography(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
      break;
    case 'nebula':
      drawNebula(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
      break;
    case 'caustics':
      drawCaustics(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
      break;
    case 'fireflies':
      drawFireflies(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
      break;
    case 'ribbons':
      drawRibbons(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
      break;
    case 'isogrid':
      drawIsogrid(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
      break;
    case 'raindrops':
      drawRaindrops(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
      break;
    case 'orbits':
      drawOrbits(ctx, width, height, elapsedSeconds, palette, gain, compact, options.pointer);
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
  ambientParallax?: boolean;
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
  ambientParallax = false,
}: BackgroundAnimationProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const elapsedRef = useRef(2.4);
  const ripplesRef = useRef<RippleEvent[]>([]);
  const targetPtrRef = useRef({ nx: 0.5, ny: 0.5, active: false });
  const smoothPtrRef = useRef<PointerState>({ nx: 0.5, ny: 0.5, active: false });
  const parallaxRef = useRef({ x: 0, y: 0, scrollY: 0, lastTransform: '' });
  const settingsRef = useRef({
    theme,
    colorScheme,
    animation,
    intensity,
    speed,
    interactive,
    ambientParallax,
  });
  const redrawRef = useRef<(() => void) | null>(null);

  settingsRef.current = {
    theme,
    colorScheme,
    animation,
    intensity,
    speed,
    interactive,
    ambientParallax,
  };

  useEffect(() => {
    if (!interactive) {
      targetPtrRef.current.active = false;
      smoothPtrRef.current.active = false;
    }
    if (!ambientParallax && canvasRef.current) {
      parallaxRef.current.x = 0;
      parallaxRef.current.y = 0;
      parallaxRef.current.lastTransform = '';
      canvasRef.current.style.transform = '';
    }
    redrawRef.current?.();
  }, [theme, colorScheme, animation, intensity, speed, interactive, ambientParallax]);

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
      // Soft ambient backdrop behind frosted glass needs at most 1.5x DPR (44% lower pixel fill on 2x displays)
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      width = window.innerWidth;
      height = window.innerHeight;
      parallaxRef.current.scrollY = window.scrollY || 0;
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
      const isIdle = document.documentElement.dataset.idle === 'true';
      const idleFactor = isIdle ? 0.35 : 1;
      elapsedRef.current += dt * getSpeedMultiplier(cfg.speed) * idleFactor;

      const targetPtr = targetPtrRef.current;
      const smoothPtr = smoothPtrRef.current;
      if ((cfg.interactive || cfg.ambientParallax) && targetPtr.active) {
        smoothPtr.nx += (targetPtr.nx - smoothPtr.nx) * 0.08;
        smoothPtr.ny += (targetPtr.ny - smoothPtr.ny) * 0.08;
        smoothPtr.active = cfg.interactive;
      } else {
        smoothPtr.active = false;
      }

      if (cfg.ambientParallax) {
        const maxX = Math.min(26, width * 0.025);
        const maxY = Math.min(18, height * 0.025);
        const pxTarget = targetPtr.active ? (0.5 - targetPtr.nx) * maxX * 2 : 0;
        const scrollShift = Math.max(-maxY * 0.65, Math.min(maxY * 0.65, -parallaxRef.current.scrollY * 0.035));
        const ptrY = targetPtr.active ? (0.5 - targetPtr.ny) * maxY * 1.4 : 0;
        const pyTarget = Math.max(-maxY, Math.min(maxY, ptrY + scrollShift));
        parallaxRef.current.x += (pxTarget - parallaxRef.current.x) * 0.07;
        parallaxRef.current.y += (pyTarget - parallaxRef.current.y) * 0.07;
        const nextTransform = `translate3d(${parallaxRef.current.x.toFixed(2)}px, ${parallaxRef.current.y.toFixed(2)}px, 0) scale(1.06)`;
        if (nextTransform !== parallaxRef.current.lastTransform) {
          parallaxRef.current.lastTransform = nextTransform;
          canvas.style.transform = nextTransform;
        }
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
      if ((!cfg.interactive && !cfg.ambientParallax) || e.pointerType === 'touch' || width <= 0 || height <= 0) return;
      targetPtrRef.current.nx = Math.min(1, Math.max(0, e.clientX / width));
      targetPtrRef.current.ny = Math.min(1, Math.max(0, e.clientY / height));
      targetPtrRef.current.active = true;

      if (cfg.interactive && cfg.animation === 'ripples' && elapsedRef.current - lastMoveRippleAt > 0.65) {
        lastMoveRippleAt = elapsedRef.current;
        pushRipple(e.clientX, e.clientY);
      }
    };

    const onScroll = () => {
      parallaxRef.current.scrollY = window.scrollY || 0;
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
    window.addEventListener('scroll', onScroll, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    document.addEventListener('pointerleave', onPointerLeave);

    return () => {
      redrawRef.current = null;
      stopLoop();
      window.removeEventListener('resize', resize);
      window.removeEventListener('scroll', onScroll);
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
