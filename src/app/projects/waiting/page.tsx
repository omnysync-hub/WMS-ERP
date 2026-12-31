"use client";

import WaitingForYou from "@/components/projects/WaitingForYou";

export default function WaitingPage() {
  return (
    <div className="space-y-5 w-full min-w-0 max-w-5xl mx-auto pb-16">
      <header>
        <h1 className="text-xl font-bold text-[#18181B]">Waiting for you</h1>
        <p className="text-sm text-[#71717A] mt-1">Approve from here, or open an item to check it first.</p>
      </header>
      <WaitingForYou />
    </div>
  );
}
