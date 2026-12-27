import MobileHomePage from "../MobileHomePage";
import { PreviewStyle } from "../../preview/PreviewStyle";
import type { SearchParams } from "@/lib/server/page";

export default function MobilePreview({ searchParams }: { searchParams?: SearchParams }) {
  return (
    <div id="review">
      <PreviewStyle />
      <MobileHomePage searchParams={searchParams} preview />
    </div>
  );
}
