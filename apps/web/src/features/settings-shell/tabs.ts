import { type TeamRole, roleAtLeast } from "@dodok/shared";
import {
  ActivityIcon,
  ArchiveIcon,
  ArrowUpCircleIcon,
  BellIcon,
  BotIcon,
  type LucideIcon,
  ShieldCheckIcon,
  UserIcon,
  UsersIcon,
  ZapIcon,
} from "lucide-react";

/** 탭을 보일지 가르는 것 */
export type SettingsViewer = {
  role: TeamRole | undefined;
  /** 업데이트할 수 있는 연결이 있다 — admin 이상이거나 내 연결이 있다 */
  canUpdate: boolean;
};

export type SettingsTab = {
  path: string;
  label: string;
  icon: LucideIcon;
  /** 탭 목록에 보이는가 — 숨김은 편의다. 직접 주소로 오면 페이지가 「권한이 없습니다」를 그리고 서버가 막는다 */
  visible: (viewer: SettingsViewer) => boolean;
};

const everyone = () => true;
const managers = ({ role }: SettingsViewer) => roleAtLeast(role, "admin");

export const CONNECTION_TAB = "/settings/connection";
export const UPDATES_TAB = "/settings/connection/updates";

/**
 * `/settings` 의 탭 — 묶음과 그 안의 순서가 곧 메뉴의 순서다. 자동화·멤버·운영은 admin 이상(팀 스펙 「역할과 권한」 표).
 * 역할을 모르는 옛 me 는 member 와 같이 본다
 */
export const SETTINGS_GROUPS = [
  {
    label: "나",
    tabs: [
      { path: "/settings/account", label: "내 계정", icon: UserIcon, visible: everyone },
      { path: "/settings/security", label: "보안", icon: ShieldCheckIcon, visible: everyone },
      { path: "/settings/notifications", label: "알림", icon: BellIcon, visible: everyone },
    ],
  },
  {
    label: "에이전트",
    tabs: [
      // 무엇을 고칠 수 있는지는 상세가 역할대로 가른다
      { path: CONNECTION_TAB, label: "에이전트와 연결", icon: BotIcon, visible: everyone },
      { path: UPDATES_TAB, label: "업데이트", icon: ArrowUpCircleIcon, visible: (v) => v.canUpdate },
      // 실행 비용을 만드는 설정이라 admin 이상
      { path: "/settings/automations", label: "자동화", icon: ZapIcon, visible: managers },
    ],
  },
  {
    label: "워크스페이스",
    tabs: [
      { path: "/settings/members", label: "멤버", icon: UsersIcon, visible: managers },
      // 읽기는 누구나, 「보관 해제」만 admin 이상(채널 보관 스펙 「웹」 절)
      { path: "/settings/channels", label: "보관한 채널", icon: ArchiveIcon, visible: everyone },
      { path: "/settings/operations", label: "운영", icon: ActivityIcon, visible: managers },
    ],
  },
] as const satisfies readonly { label: string; tabs: readonly SettingsTab[] }[];
