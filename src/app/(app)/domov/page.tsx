import type { Metadata } from "next";
import { HomeRoute } from "@/components/workspace/HomeRoute";

export const metadata: Metadata = { title: "Domov · Sparko" };

/** Home: catalog covers / item list, SPARko actions and the product rail (all client-driven). */
export default function HomePage() {
  return <HomeRoute />;
}
