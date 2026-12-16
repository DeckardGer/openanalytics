import type { Metadata } from "next";
import { VisitorProfileView } from "@/components/dashboard/visitor-profile-view";

export const metadata: Metadata = {
  title: "Visitor | Open Analytics",
};

/** One visitor's profile (`GET .../analytics/visitor-profile`). */
export default function VisitorProfilePage() {
  return <VisitorProfileView />;
}
