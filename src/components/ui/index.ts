export { Card, type CardProps } from './Card';
export { Button, type ButtonProps } from './Button';
export { Switch, type SwitchProps } from './Switch';
export { Badge, type BadgeProps } from './Badge';
export { SubTabs, type SubTabsProps, type SubTabItem } from './SubTabs';
export { ProgressBar, type ProgressBarProps } from './ProgressBar';
export { Sparkline, type SparklineProps } from './Sparkline';
export { RingGauge, type RingGaugeProps } from './RingGauge';
export { ConfirmModal, type ConfirmModalProps } from './ConfirmModal';
export {
  ToastContainer,
  type ToastAction,
  type ToastContainerProps,
  type ToastItem,
  type ToastTone,
} from './Toast';

import type { NavSectionId } from '../Sidebar';

export interface ModulePageProps {
  isAdmin: boolean;
  onNotify: (
    msg: string,
    tone?: 'success' | 'warning' | 'error' | 'info',
    action?: { label: string; onClick: () => void }
  ) => void;
  onRequestAdmin: () => void;
  onRefreshTelemetry?: () => void;
  initialSubTab?: string;
  onNavigate?: (
    page: NavSectionId,
    subTab?: string
  ) => void;
  onRecordImpact?: (delta: {
    freedBytes?: number;
    tweaksApplied?: number;
    ramFreedMb?: number;
    scansRun?: number;
  }) => void;
  onRequireAdmin?: (featureName: string) => void;
  onOpenWizard?: () => void;
}
