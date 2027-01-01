import React from "react";
import { requirePageUser } from "@/lib/auth/page";
import { getAllProjectsWithStats, getAllUsers, getProjects } from "@/lib/actions/projects";
import { getHomeData } from "@/lib/actions/home";
import ShellPage from "@/components/shell/ShellPage";
import HomeView from "@/components/home/HomeView";

export const dynamic = "force-dynamic";

export const metadata = { title: "Home · Tamam" };

export default async function HomePage() {
  const user = await requirePageUser("/home");

  const [projects, users, data, projectStats] = await Promise.all([
    getProjects(),
    getAllUsers(),
    getHomeData(),
    getAllProjectsWithStats(),
  ]);

  return (
    <ShellPage projects={projects as any} users={users as any}>
      <HomeView data={data} projects={projectStats.filter((p) => !p.archivedAt) as any} />
    </ShellPage>
  );
}
