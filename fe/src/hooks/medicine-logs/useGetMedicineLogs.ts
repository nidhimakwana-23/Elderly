import { useQuery } from '@tanstack/react-query';
import { format, isToday } from 'date-fns';
import { getMedicineLogs } from '../../api/medicine-logs';
import { medicineLogKeys } from './keys';

export function useGetMedicineLogs(elderlyId: string | undefined, date: Date) {
  const dateString = format(date, 'yyyy-MM-dd');
  const shouldSync = isToday(date);
  return useQuery({
    queryKey: medicineLogKeys.logsByDate(elderlyId ?? '', dateString),
    queryFn: async () => {
      const result = await getMedicineLogs(elderlyId!, dateString, shouldSync);
      return result.logs;
    },
    enabled: !!elderlyId,
  });
}
