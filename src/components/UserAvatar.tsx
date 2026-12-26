/**
 * 用户头像（v0.10.0 第 7 批）。
 *
 * 有上传图（data URL）显示圆形图片；否则显示按昵称稳定着色的纯色圆形 +
 * 首字。侧边栏、向导、空状态、关于页统一用它，尺寸由 `size` 控制。
 */
import { profileInitial, profileTint } from "../lib/profile";

interface Props {
  name: string;
  avatar?: string | null;
  /** 像素直径 */
  size?: number;
  className?: string;
}

export default function UserAvatar({ name, avatar, size = 24, className = "" }: Props) {
  if (avatar) {
    return (
      <img
        src={avatar}
        alt={`${name} 的头像`}
        width={size}
        height={size}
        draggable={false}
        title={name}
        className={`shrink-0 select-none rounded-full object-cover ${className}`}
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <span
      role="img"
      aria-label={`${name} 的头像`}
      title={name}
      className={`flex shrink-0 select-none items-center justify-center rounded-full font-semibold leading-none ${profileTint(
        name,
      )} ${className}`}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.44) }}
    >
      {profileInitial(name)}
    </span>
  );
}
