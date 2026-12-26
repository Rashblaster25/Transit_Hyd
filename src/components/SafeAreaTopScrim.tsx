export function SafeAreaTopScrim({ backgroundColor }: { backgroundColor: string }) {
  return (
    <div
      aria-hidden
      className="pointer-events-none fixed inset-x-0 top-0 z-40"
      style={{
        height: "env(safe-area-inset-top)",
        backgroundColor,
      }}
    />
  );
}
