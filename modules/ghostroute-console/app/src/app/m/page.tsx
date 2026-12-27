import type { SearchParams } from "@/lib/server/page";
import MobileHomePage from "./MobileHomePage";

export default function Page({ searchParams }: { searchParams?: SearchParams }) {
  return <MobileHomePage searchParams={searchParams} />;
}
