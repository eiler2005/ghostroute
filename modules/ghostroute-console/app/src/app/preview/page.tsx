import Dashboard from "../Dashboard";
import { PreviewStyle } from "./PreviewStyle";
import type { SearchParams } from "@/lib/server/page";
import { redirect } from "next/navigation";

export default async function Preview({ searchParams }: { searchParams?: SearchParams }) {
  if ((await searchParams)?.phone === "1") redirect("/m/preview");
  return (
    <div id="review">
      <PreviewStyle />
      <Dashboard searchParams={searchParams} preview />
    </div>
  );
}
