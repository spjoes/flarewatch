import { lazy } from 'react';

/*
 * The operator editors, loaded the first time an operator opens one. They pull in the date and
 * time pickers, react-day-picker and date-fns, which a visitor's page never needs: imported
 * directly, every fresh isolate would load and run them on its first request.
 */

export const AnnouncementFormDialog = lazy(() =>
  import('./announcements/announcement-form-dialog').then((module) => ({
    default: module.AnnouncementFormDialog,
  })),
);

export const MaintenanceFormDialog = lazy(() =>
  import('./maintenance/maintenance-form-dialog').then((module) => ({
    default: module.MaintenanceFormDialog,
  })),
);
