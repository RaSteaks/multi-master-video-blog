import type { Metadata } from "next";
import { ListHeader } from "@/components/ListHeader";
import { HomeCurator } from "./HomeCurator";

export const metadata: Metadata = { title: "首页策展", robots: { index: false, follow: false } };

export default function HomeCurationPage() {
  return (
    <main className="shell page-stack">
      <ListHeader title="首页策展" lead="只调整首页展区，不改变栏目顺序和头像放映。" />
      <HomeCurator />
    </main>
  );
}
