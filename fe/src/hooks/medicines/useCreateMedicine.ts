import { useMutation, useQueryClient } from '@tanstack/react-query';
import { createMedicine } from '../../api/medicines';
import { medicineKeys } from './keys';
import { medicineLogKeys } from '../medicine-logs/keys';

export function useCreateMedicine() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: createMedicine,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: medicineKeys.all });
      queryClient.invalidateQueries({ queryKey: medicineLogKeys.all });
    },
  });
}
