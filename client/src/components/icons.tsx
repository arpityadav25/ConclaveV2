import React, { createContext, useContext } from 'react';
import {
  AlertCircle as LucideAlertCircle,
  AlertTriangle as LucideAlertTriangle,
  ArrowDown as LucideArrowDown,
  ArrowUp as LucideArrowUp,
  ArrowUpRight as LucideArrowUpRight,
  Ban as LucideBan,
  Check as LucideCheck,
  CheckCircle2 as LucideCheckCircle2,
  ChevronDown as LucideChevronDown,
  ChevronRight as LucideChevronRight,
  ChevronUp as LucideChevronUp,
  Clock as LucideClock,
  Copy as LucideCopy,
  Cpu as LucideCpu,
  Download as LucideDownload,
  Edit3 as LucideEdit3,
  ExternalLink as LucideExternalLink,
  Eye as LucideEye,
  EyeOff as LucideEyeOff,
  FileCheck2 as LucideFileCheck2,
  FileText as LucideFileText,
  FileUp as LucideFileUp,
  GitBranch as LucideGitBranch,
  Globe as LucideGlobe,
  KeyRound as LucideKeyRound,
  Layers as LucideLayers,
  Lock as LucideLock,
  LogOut as LucideLogOut,
  Menu as LucideMenu,
  MessageSquare as LucideMessageSquare,
  MessageSquarePlus as LucideMessageSquarePlus,
  Monitor as LucideMonitor,
  Moon as LucideMoon,
  Palette as LucidePalette,
  PanelRightClose as LucidePanelRightClose,
  PanelRightOpen as LucidePanelRightOpen,
  Paperclip as LucidePaperclip,
  Pause as LucidePause,
  Pencil as LucidePencil,
  Play as LucidePlay,
  Plus as LucidePlus,
  RefreshCw as LucideRefreshCw,
  RotateCcw as LucideRotateCcw,
  Save as LucideSave,
  Search as LucideSearch,
  Send as LucideSend,
  Settings as LucideSettings,
  Shield as LucideShield,
  Sparkles as LucideSparkles,
  Square as LucideSquare,
  Sun as LucideSun,
  Tag as LucideTag,
  Trash2 as LucideTrash2,
  Upload as LucideUpload,
  Users as LucideUsers,
  X as LucideX,
} from 'lucide-react';
import {
  ArrowCounterClockwise as PhArrowCounterClockwise,
  ArrowDown as PhArrowDown,
  ArrowSquareOut as PhArrowSquareOut,
  ArrowUp as PhArrowUp,
  ArrowUpRight as PhArrowUpRight,
  ArrowsClockwise as PhArrowsClockwise,
  CaretDown as PhCaretDown,
  CaretRight as PhCaretRight,
  CaretUp as PhCaretUp,
  ChatCircle as PhChatCircle,
  ChatCircleDots as PhChatCircleDots,
  Check as PhCheck,
  CheckCircle as PhCheckCircle,
  ClipboardText as PhClipboardText,
  Clock as PhClock,
  Copy as PhCopy,
  Cpu as PhCpu,
  DownloadSimple as PhDownloadSimple,
  Eye as PhEye,
  EyeSlash as PhEyeSlash,
  FileArrowUp as PhFileArrowUp,
  FileText as PhFileText,
  FloppyDisk as PhFloppyDisk,
  GearSix as PhGearSix,
  GitBranch as PhGitBranch,
  Globe as PhGlobe,
  Key as PhKey,
  List as PhList,
  Lock as PhLock,
  MagnifyingGlass as PhMagnifyingGlass,
  Monitor as PhMonitor,
  Moon as PhMoon,
  Palette as PhPalette,
  PaperPlaneTilt as PhPaperPlaneTilt,
  Paperclip as PhPaperclip,
  Pause as PhPause,
  PencilSimple as PhPencilSimple,
  PencilSimpleLine as PhPencilSimpleLine,
  Play as PhPlay,
  Plus as PhPlus,
  Prohibit as PhProhibit,
  Shield as PhShield,
  SidebarSimple as PhSidebarSimple,
  SignOut as PhSignOut,
  Sparkle as PhSparkle,
  Square as PhSquare,
  Stack as PhStack,
  Sun as PhSun,
  Tag as PhTag,
  Trash as PhTrash,
  UploadSimple as PhUploadSimple,
  Users as PhUsers,
  Warning as PhWarning,
  WarningCircle as PhWarningCircle,
  X as PhX,
  type Icon as PhosphorIcon,
  type IconWeight,
} from '@phosphor-icons/react';
import {
  ArrowDown as PxArrowDown,
  ArrowUp as PxArrowUp,
  Attachment as PxAttachment,
  Cancel as PxCancel,
  Check as PxCheck,
  CheckboxOn as PxCheckboxOn,
  ChevronDown as PxChevronDown,
  ChevronRight as PxChevronRight,
  ChevronUp as PxChevronUp,
  Clock as PxClock,
  Close as PxClose,
  ColorsSwatch as PxColorsSwatch,
  Copy as PxCopy,
  Cpu as PxCpu,
  Download as PxDownload,
  ExternalLink as PxExternalLink,
  Eye as PxEye,
  EyeOff as PxEyeOff,
  FileText as PxFileText,
  Files as PxFiles,
  GitBranch as PxGitBranch,
  Globe as PxGlobe,
  Grid2x22 as PxGrid2x22,
  Key as PxKey,
  Label as PxLabel,
  Layout as PxLayout,
  Lock as PxLock,
  Logout as PxLogout,
  Menu as PxMenu,
  Message as PxMessage,
  MessageText as PxMessageText,
  Monitor as PxMonitor,
  Moon as PxMoon,
  Pause as PxPause,
  Pencil as PxPencil,
  Play as PxPlay,
  Plus as PxPlus,
  Refresh as PxRefresh,
  Save as PxSave,
  Search as PxSearch,
  Send as PxSend,
  SettingsCog as PxSettingsCog,
  Shield as PxShield,
  Sparkles as PxSparkles,
  SquareAlert as PxSquareAlert,
  Stop as PxStop,
  Sun as PxSun,
  Trash as PxTrash,
  Undo as PxUndo,
  Upload as PxUpload,
  Users as PxUsers,
  WarningDiamond as PxWarningDiamond,
} from 'pixelarticons/react';
import type { IconStyleId } from '@/utils/appearance';

export interface AppIconProps extends React.SVGProps<SVGSVGElement> {
  size?: number | string;
  strokeWidth?: number | string;
  absoluteStrokeWidth?: boolean;
}

const IconStyleContext = createContext<IconStyleId>('default');

export function IconStyleProvider({
  style,
  children,
}: {
  style: IconStyleId;
  children: React.ReactNode;
}) {
  return (
    <IconStyleContext.Provider value={style}>
      {children}
    </IconStyleContext.Provider>
  );
}

export function useIconStyle(): IconStyleId {
  return useContext(IconStyleContext);
}

/**
 * Scope an explicit icon style to a subtree (used for live style previews).
 */
export function IconStyleScope({
  style,
  children,
}: {
  style: IconStyleId;
  children: React.ReactNode;
}) {
  return (
    <IconStyleContext.Provider value={style}>
      {children}
    </IconStyleContext.Provider>
  );
}

function getPhosphorWeight(style: IconStyleId): IconWeight {
  switch (style) {
    case 'minimal':
      return 'thin';
    case 'bold':
      return 'fill';
    case 'duotone':
      return 'duotone';
    case 'comic':
      return 'fill';
    case 'scifi':
      return 'regular';
    case 'sketch':
      return 'bold';
    default:
      return 'regular';
  }
}

const SCIFI_HUD_RETICLE = (
  <g
    className="conclave-scifi-hud"
    fill="none"
    strokeWidth="15"
    strokeLinecap="square"
    strokeLinejoin="miter"
    aria-hidden="true"
  >
    <path d="M-16 40V-16H40" />
    <path d="M216 -16H272V40" />
    <path d="M272 216V272H216" />
    <path d="M40 272H-16V216" />
  </g>
);

type SvgComponent = React.ComponentType<React.SVGProps<SVGSVGElement>>;

function createAdaptiveIcon(
  displayName: string,
  LucideComp: React.ComponentType<AppIconProps>,
  PhosphorComp: PhosphorIcon,
  PixelComp: SvgComponent
): React.FC<AppIconProps> {
  const AdaptiveIcon: React.FC<AppIconProps> = ({
    className = '',
    size,
    strokeWidth,
    absoluteStrokeWidth,
    children,
    ...rest
  }) => {
    const iconStyle = useIconStyle();
    const styleClass = `conclave-icon conclave-icon-${iconStyle} ${className}`.trim();

    if (iconStyle === 'default') {
      return (
        <LucideComp
          className={styleClass}
          size={size}
          strokeWidth={strokeWidth}
          absoluteStrokeWidth={absoluteStrokeWidth}
          {...rest}
        >
          {children}
        </LucideComp>
      );
    }

    if (iconStyle === 'pixel') {
      return (
        <PixelComp
          className={styleClass}
          width={size}
          height={size}
          {...rest}
        >
          {children}
        </PixelComp>
      );
    }

    const weight = getPhosphorWeight(iconStyle);
    return (
      <PhosphorComp
        className={styleClass}
        weight={weight}
        size={size ?? '1em'}
        {...(rest as React.SVGAttributes<SVGSVGElement>)}
      >
        {iconStyle === 'scifi' ? SCIFI_HUD_RETICLE : null}
        {children}
      </PhosphorComp>
    );
  };

  AdaptiveIcon.displayName = displayName;
  return AdaptiveIcon;
}

export const AlertCircle = createAdaptiveIcon('AlertCircle', LucideAlertCircle, PhWarningCircle, PxSquareAlert);
export const AlertTriangle = createAdaptiveIcon('AlertTriangle', LucideAlertTriangle, PhWarning, PxWarningDiamond);
export const ArrowDown = createAdaptiveIcon('ArrowDown', LucideArrowDown, PhArrowDown, PxArrowDown);
export const ArrowUp = createAdaptiveIcon('ArrowUp', LucideArrowUp, PhArrowUp, PxArrowUp);
export const ArrowUpRight = createAdaptiveIcon('ArrowUpRight', LucideArrowUpRight, PhArrowUpRight, PxExternalLink);
export const Ban = createAdaptiveIcon('Ban', LucideBan, PhProhibit, PxCancel);
export const Check = createAdaptiveIcon('Check', LucideCheck, PhCheck, PxCheck);
export const CheckCircle2 = createAdaptiveIcon('CheckCircle2', LucideCheckCircle2, PhCheckCircle, PxCheckboxOn);
export const ChevronDown = createAdaptiveIcon('ChevronDown', LucideChevronDown, PhCaretDown, PxChevronDown);
export const ChevronRight = createAdaptiveIcon('ChevronRight', LucideChevronRight, PhCaretRight, PxChevronRight);
export const ChevronUp = createAdaptiveIcon('ChevronUp', LucideChevronUp, PhCaretUp, PxChevronUp);
export const Clock = createAdaptiveIcon('Clock', LucideClock, PhClock, PxClock);
export const Copy = createAdaptiveIcon('Copy', LucideCopy, PhCopy, PxCopy);
export const Cpu = createAdaptiveIcon('Cpu', LucideCpu, PhCpu, PxCpu);
export const Download = createAdaptiveIcon('Download', LucideDownload, PhDownloadSimple, PxDownload);
export const Edit3 = createAdaptiveIcon('Edit3', LucideEdit3, PhPencilSimpleLine, PxPencil);
export const ExternalLink = createAdaptiveIcon('ExternalLink', LucideExternalLink, PhArrowSquareOut, PxExternalLink);
export const Eye = createAdaptiveIcon('Eye', LucideEye, PhEye, PxEye);
export const EyeOff = createAdaptiveIcon('EyeOff', LucideEyeOff, PhEyeSlash, PxEyeOff);
export const FileCheck2 = createAdaptiveIcon('FileCheck2', LucideFileCheck2, PhClipboardText, PxFiles);
export const FileText = createAdaptiveIcon('FileText', LucideFileText, PhFileText, PxFileText);
export const FileUp = createAdaptiveIcon('FileUp', LucideFileUp, PhFileArrowUp, PxUpload);
export const GitBranch = createAdaptiveIcon('GitBranch', LucideGitBranch, PhGitBranch, PxGitBranch);
export const Globe = createAdaptiveIcon('Globe', LucideGlobe, PhGlobe, PxGlobe);
export const KeyRound = createAdaptiveIcon('KeyRound', LucideKeyRound, PhKey, PxKey);
export const Layers = createAdaptiveIcon('Layers', LucideLayers, PhStack, PxGrid2x22);
export const Lock = createAdaptiveIcon('Lock', LucideLock, PhLock, PxLock);
export const LogOut = createAdaptiveIcon('LogOut', LucideLogOut, PhSignOut, PxLogout);
export const Menu = createAdaptiveIcon('Menu', LucideMenu, PhList, PxMenu);
export const MessageSquare = createAdaptiveIcon('MessageSquare', LucideMessageSquare, PhChatCircle, PxMessage);
export const MessageSquarePlus = createAdaptiveIcon('MessageSquarePlus', LucideMessageSquarePlus, PhChatCircleDots, PxMessageText);
export const Monitor = createAdaptiveIcon('Monitor', LucideMonitor, PhMonitor, PxMonitor);
export const Moon = createAdaptiveIcon('Moon', LucideMoon, PhMoon, PxMoon);
export const Palette = createAdaptiveIcon('Palette', LucidePalette, PhPalette, PxColorsSwatch);
export const PanelRightClose = createAdaptiveIcon('PanelRightClose', LucidePanelRightClose, PhSidebarSimple, PxLayout);
export const PanelRightOpen = createAdaptiveIcon('PanelRightOpen', LucidePanelRightOpen, PhSidebarSimple, PxLayout);
export const Paperclip = createAdaptiveIcon('Paperclip', LucidePaperclip, PhPaperclip, PxAttachment);
export const Pause = createAdaptiveIcon('Pause', LucidePause, PhPause, PxPause);
export const Pencil = createAdaptiveIcon('Pencil', LucidePencil, PhPencilSimple, PxPencil);
export const Play = createAdaptiveIcon('Play', LucidePlay, PhPlay, PxPlay);
export const Plus = createAdaptiveIcon('Plus', LucidePlus, PhPlus, PxPlus);
export const RefreshCw = createAdaptiveIcon('RefreshCw', LucideRefreshCw, PhArrowsClockwise, PxRefresh);
export const RotateCcw = createAdaptiveIcon('RotateCcw', LucideRotateCcw, PhArrowCounterClockwise, PxUndo);
export const Save = createAdaptiveIcon('Save', LucideSave, PhFloppyDisk, PxSave);
export const Search = createAdaptiveIcon('Search', LucideSearch, PhMagnifyingGlass, PxSearch);
export const Send = createAdaptiveIcon('Send', LucideSend, PhPaperPlaneTilt, PxSend);
export const Settings = createAdaptiveIcon('Settings', LucideSettings, PhGearSix, PxSettingsCog);
export const Shield = createAdaptiveIcon('Shield', LucideShield, PhShield, PxShield);
export const Sparkles = createAdaptiveIcon('Sparkles', LucideSparkles, PhSparkle, PxSparkles);
export const Square = createAdaptiveIcon('Square', LucideSquare, PhSquare, PxStop);
export const Sun = createAdaptiveIcon('Sun', LucideSun, PhSun, PxSun);
export const Tag = createAdaptiveIcon('Tag', LucideTag, PhTag, PxLabel);
export const Trash2 = createAdaptiveIcon('Trash2', LucideTrash2, PhTrash, PxTrash);
export const Upload = createAdaptiveIcon('Upload', LucideUpload, PhUploadSimple, PxUpload);
export const Users = createAdaptiveIcon('Users', LucideUsers, PhUsers, PxUsers);
export const X = createAdaptiveIcon('X', LucideX, PhX, PxClose);
