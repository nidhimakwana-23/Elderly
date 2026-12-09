import React, { useState } from 'react';
import { format, isToday } from 'date-fns';
import { CalendarView } from '../components/Medication/CalendarView';
import { DailyProgress } from '../components/Medication/DailyProgress';
import { DashboardWidget } from '../components/Medication/DashboardWidget';
import { MedicineCard } from '../components/Medication/MedicineCard';
import { MonthlyReport } from '../components/Medication/MonthlyReport';
import { VoiceMedicineAssistant } from '../components/Medication/VoiceMedicineAssistant';
import { Bell } from 'lucide-react';
import { useFamilyMember } from '../context/FamilyMemberContext';
import { useGetMedicineLogs } from '../hooks/medicine-logs/useGetMedicineLogs';
import { useUpdateLogStatus } from '../hooks/medicine-logs/useUpdateLogStatus';
import type { MedicineStatus } from '../types/medication';

const periods = ['Morning', 'Afternoon', 'Evening', 'Night'] as const;

export const MedicationTracker: React.FC = () => {
  const [selectedDate, setSelectedDate] = useState<Date>(new Date());

  // ── Active Family Member Context ──────────────────────────────────────────
  const { activeMemberId, activeMemberName, isSelf } = useFamilyMember();
  const elderlyId = activeMemberId;

  // ── Data ──────────────────────────────────────────────────────────────────
  const { data: logs = [], isLoading } = useGetMedicineLogs(elderlyId, selectedDate);
  const updateStatusMutation = useUpdateLogStatus(elderlyId, selectedDate);

  // ── Handlers ──────────────────────────────────────────────────────────────
  const handleUpdateStatus = async (
    id: string,
    status: MedicineStatus,
    skippedReason?: string,
  ) => {
    const takenTime =
      status === 'Taken'
        ? new Date().toLocaleTimeString('en-US', {
            hour12: true,
            hour: '2-digit',
            minute: '2-digit',
          })
        : undefined;

    await updateStatusMutation.mutateAsync({
      logId: id,
      payload: { status, skippedReason, takenTime, inputMethod: 'MANUAL' },
    });
  };

  const handleVoiceUpdated = () => {
    if (!isToday(selectedDate)) {
      setSelectedDate(new Date());
    }
  };

  const getLogsForPeriod = (period: string) =>
    logs.filter((log) => log.period === period);

  const otherLogs = logs.filter(
    (log) => !log.period || !(periods as readonly string[]).includes(log.period),
  );

  return (
    <div className="min-h-screen bg-gray-50 text-gray-900 pb-12">
      <header className="bg-white shadow-sm sticky top-0 z-10">
        <div className="max-w-5xl mx-auto px-4 py-4 flex justify-between items-center">
          <div className="flex items-baseline gap-2">
            <h1 className="text-2xl font-extrabold text-indigo-900 tracking-tight">
              Medication Tracker
            </h1>
            {!isSelf && (
              <span className="text-sm font-semibold text-indigo-600 bg-indigo-50 px-2.5 py-1 rounded-full">
                for {activeMemberName}
              </span>
            )}
          </div>
          <button className="p-2 rounded-full hover:bg-gray-100 relative transition-colors">
            <Bell size={24} className="text-gray-600" />
            <span className="absolute top-1 right-1 w-2.5 h-2.5 bg-red-500 rounded-full" />
          </button>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-4 py-8">
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          <div className="lg:col-span-2">
            <VoiceMedicineAssistant
              elderlyId={elderlyId}
              activeMemberName={activeMemberName}
              isSelf={isSelf}
              onVoiceUpdated={handleVoiceUpdated}
            />

            <CalendarView selectedDate={selectedDate} onChangeDate={setSelectedDate} />

            <div className="mb-6 flex justify-between items-center">
              <h2 className="text-xl font-bold text-gray-800">
                Schedule for {format(selectedDate, 'dd MMM yyyy')}
              </h2>
            </div>

            {isLoading ? (
              <div className="py-12 flex justify-center">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600" />
              </div>
            ) : (
              <div className="space-y-8">
                {periods.map((period) => {
                  const periodLogs = getLogsForPeriod(period);
                  if (periodLogs.length === 0) return null;
                  return (
                    <div key={period} className="bg-white p-6 rounded-xl shadow-sm border border-gray-100">
                      <h3 className="text-lg font-bold mb-4 text-indigo-900 border-b pb-2">
                        {period}
                      </h3>
                      <div className="space-y-4">
                        {periodLogs.map((log) => (
                          <MedicineCard
                            key={log.id}
                            log={log}
                            onUpdateStatus={handleUpdateStatus}
                          />
                        ))}
                      </div>
                    </div>
                  );
                })}

                {otherLogs.length > 0 && (
                  <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-100">
                    <h3 className="text-lg font-bold mb-4 text-indigo-900 border-b pb-2">
                      Scheduled Medicines
                    </h3>
                    <div className="space-y-4">
                      {otherLogs.map((log) => (
                        <MedicineCard
                          key={log.id}
                          log={log}
                          onUpdateStatus={handleUpdateStatus}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {logs.length === 0 && (
                  <div className="bg-white p-12 rounded-xl border text-center text-gray-500 shadow-sm">
                    No medications scheduled for this date.
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="space-y-6">
            <DashboardWidget logs={logs} />
            <DailyProgress logs={logs} />
          </div>
        </div>

        <MonthlyReport elderlyId={elderlyId ?? ''} />
      </main>
    </div>
  );
};
