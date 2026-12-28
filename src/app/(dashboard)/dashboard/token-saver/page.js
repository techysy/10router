// Token 节省器已迁入实验性页「独立开关」子卡片；旧地址直接重定向，不再提供独立页面。
import { redirect } from "next/navigation";

export default function TokenSaverPage() {
  redirect("/dashboard/experimental#token-saver");
}
