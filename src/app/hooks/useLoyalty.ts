import { useCallback, useEffect, useMemo, useState } from 'react';
import { appConfig } from '../../config/appConfig';
import { getErrorMessage } from '../../lib/errorMessage';
import { requireSupabaseClient, type LoyaltyRedemption, type LoyaltyReward, type LoyaltySettings } from '../../lib/supabase';
import { getLoyaltySettings, getUserLoyaltyPoints, listLoyaltyRewards, listUserLoyaltyRedemptions, redeemLoyaltyReward } from '../../repositories/quickbiteRepository';

export function useLoyalty(userId: string | undefined, _orders?: unknown) {
  void _orders;
  const [settings, setSettings] = useState<LoyaltySettings | null>(null);
  const [rewards, setRewards] = useState<LoyaltyReward[]>([]);
  const [redemptions, setRedemptions] = useState<LoyaltyRedemption[]>([]);
  const [earnedPoints, setEarnedPoints] = useState(0);
  const [loading, setLoading] = useState(Boolean(userId));
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!userId) return;
    try {
      setError(null);
      const nextSettings = await getLoyaltySettings();
      setSettings(nextSettings);
      if (!nextSettings.enabled) {
        setRewards([]);
        setRedemptions([]);
        setEarnedPoints(0);
        return;
      }

      const [nextRewards, nextRedemptions, nextEarnedPoints] = await Promise.all([
        listLoyaltyRewards(),
        listUserLoyaltyRedemptions(userId),
        getUserLoyaltyPoints(userId),
      ]);
      setRewards(nextRewards);
      setRedemptions(nextRedemptions);
      setEarnedPoints(nextEarnedPoints);
    } catch (nextError) {
      setError(getErrorMessage(nextError, 'No se pudo cargar el programa de puntos.'));
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    if (!userId) {
      setLoading(false);
      return;
    }

    // userId is populated asynchronously by StudentRewardsPage after reading
    // the auth session. The hook's useState initializer therefore starts false
    // on the first render; mark the newly-started settings fetch as loading
    // before the page decides whether loyalty is disabled and redirects.
    setLoading(true);
    void refresh();

    const refreshDelay = Math.max(appConfig.dataRefreshIntervalMs, 15_000);
    const interval = window.setInterval(() => void refresh(), refreshDelay);
    if (!appConfig.supabaseRealtimeEnabled) {
      return () => window.clearInterval(interval);
    }

    const supabase = requireSupabaseClient();
    const channel = supabase
      .channel(`loyalty-${userId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'loyalty_settings' }, () => void refresh())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'loyalty_rewards' }, () => void refresh())
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'loyalty_redemptions', filter: `user_id=eq.${userId}` },
        () => void refresh(),
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'loyalty_point_ledger', filter: `user_id=eq.${userId}` },
        () => void refresh(),
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'orders', filter: `user_id=eq.${userId}` },
        () => void refresh(),
      )
      .subscribe();

    return () => {
      window.clearInterval(interval);
      void supabase.removeChannel(channel);
    };
  }, [refresh, userId]);

  const spentPoints = useMemo(
    () => redemptions
      .filter((redemption) => redemption.status !== 'cancelled')
      .reduce((sum, redemption) => sum + redemption.points_spent, 0),
    [redemptions],
  );

  const redeem = useCallback(async (rewardId: string) => {
    const redemption = await redeemLoyaltyReward(rewardId);
    await refresh();
    return redemption;
  }, [refresh]);

  // StudentRewardsPage resolves the session user asynchronously. On the first
  // render with that new userId, React has not run this hook's effect yet, so
  // the state initializer can still be false. Treat an unresolved settings
  // value as loading until the first request succeeds or fails; otherwise the
  // page can redirect to /student/features before learning that loyalty is on.
  const isLoading = loading || Boolean(userId && settings === null && error === null);

  return {
    availablePoints: settings?.enabled ? Math.max(earnedPoints - spentPoints, 0) : 0,
    enabled: settings?.enabled === true,
    error,
    loading: isLoading,
    redeem,
    redemptions,
    rewards,
    settings,
    refresh,
  };
}
