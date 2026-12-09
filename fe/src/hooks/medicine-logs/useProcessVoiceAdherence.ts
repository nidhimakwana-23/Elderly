import { useMutation, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import {
  processVoiceAdherence,
  type ProcessVoiceAdherencePayload,
} from '../../api/medicine-logs';
import { medicineLogKeys } from './keys';

export function useProcessVoiceAdherence(elderlyId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (payload: ProcessVoiceAdherencePayload) => processVoiceAdherence(payload),
    onSuccess: (response) => {
      const targetId = elderlyId ?? '';
      const todayString = format(new Date(), 'yyyy-MM-dd');

      if (response.updated && response.log && targetId) {
        queryClient.setQueryData<import('../../types/medication').MedicineLog[]>(
          medicineLogKeys.logsByDate(targetId, response.log.scheduledDate || todayString),
          (old) => {
            if (!old) return old;
            const exists = old.some((l) => l.id === response.log!.id);
            return exists
              ? old.map((l) => (l.id === response.log!.id ? response.log! : l))
              : [...old, response.log!];
          },
        );
      }

      if (targetId) {
        queryClient.invalidateQueries({
          queryKey: medicineLogKeys.logs(targetId),
        });
        queryClient.invalidateQueries({
          queryKey: medicineLogKeys.reports(targetId),
        });
      }
    },
  });
}
