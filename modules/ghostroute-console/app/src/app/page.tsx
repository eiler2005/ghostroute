import type { SearchParams } from "@/lib/server/page";
import Dashboard from "./Dashboard";

export default function Page({ searchParams }: { searchParams?: SearchParams }) {
  return <Dashboard searchParams={searchParams} />;
}
